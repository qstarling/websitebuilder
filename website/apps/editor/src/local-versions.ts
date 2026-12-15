/**
 * Earlier versions of local projects: which to keep and which to drop. One version per stretch of editing, rather
 * than one per save, since saves come 400 ms after typing pauses and would cover only seconds of work. Pure rules
 * here; local-safety.ts applies them to the device's IndexedDB (local-vault.ts).
 */

import type { Vault } from './local-vault';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export interface VersionPolicy {
  /** How old the newest version must be before a save keeps another. */
  interval: number;
  perProject: number;
  maxAge: number;
  /** For all projects together. */
  totalBytes: number;
}

export const POLICY: VersionPolicy = { interval: 10 * MINUTE_MS, perProject: 30, maxAge: 30 * DAY_MS, totalBytes: 50 * 1024 * 1024 };

/** A kept version, without its document. */
export interface VersionInfo {
  key: number;
  projectId: string;
  savedAt: number;
  bytes: number;
}

/** Whether a version is due: the project has none yet, or its newest is `interval` old. */
export const due = (newest: VersionInfo | undefined, now: number, interval: number): boolean =>
  newest === undefined || now - newest.savedAt >= interval;

/** The versions newest first, each with whether it is its project's newest, which is always kept. */
function ranked(entries: readonly VersionInfo[]): { version: VersionInfo; newest: boolean; place: number }[] {
  const seen = new Map<string, number>();
  return [...entries]
    .sort((a, b) => b.savedAt - a.savedAt || b.key - a.key)
    .map((version) => {
      const place = (seen.get(version.projectId) ?? 0) + 1;
      seen.set(version.projectId, place);
      return { version, newest: place === 1, place };
    });
}

/**
 * The keys of the versions `policy` drops: past the number kept per project or past their age, then the oldest of
 * all projects until the total fits. A project's newest version stays whatever its age or size.
 */
export function planVersions(entries: readonly VersionInfo[], now: number, policy: VersionPolicy): number[] {
  const rows = ranked(entries);
  const drop = new Set(rows
    .filter(({ version, newest, place }) => !newest && (place > policy.perProject || now - version.savedAt > policy.maxAge))
    .map(({ version }) => version.key));
  let total = rows.reduce((sum, { version }) => sum + (drop.has(version.key) ? 0 : version.bytes), 0);
  for (const { version, newest } of rows.reverse()) {
    if (total <= policy.totalBytes) break;
    if (newest || drop.has(version.key)) continue;
    drop.add(version.key);
    total -= version.bytes;
  }
  return [...drop];
}

/** The oldest quarter of all versions, to make room when the browser's storage is full; never a project's newest. */
export function evictOldest(entries: readonly VersionInfo[]): number[] {
  return ranked(entries)
    .filter(({ newest }) => !newest)
    .reverse()
    .slice(0, Math.ceil(entries.length / 4))
    .map(({ version }) => version.key);
}

export const isQuotaError = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === 'QuotaExceededError';

/** Runs `write`; when the browser's storage is full, drops the oldest versions and runs it once more. */
export async function withRoom(vault: Vault, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    await vault.dropVersions(evictOldest(await vault.listVersions()));
    await write();
  }
}
