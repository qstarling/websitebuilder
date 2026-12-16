/**
 * The Projects dialog's view of what is where: each local project's sync badge, and the account's projects this
 * device does not have. Pure, so it is tested without a browser.
 */

import type { DeletedProject, ProjectSummary } from './api/remote-projects';
import { describeAge, revisionOf, type ProjectMeta } from './projects';

type SyncBadge = 'device' | 'synced' | 'unsynced' | 'other-account';

export const BADGE_LABELS: Record<SyncBadge, string> = {
  device: 'On this device',
  synced: 'Synced',
  unsynced: 'Not synced',
  'other-account': 'Another account’s',
};

/** Where a local project stands for the account `userId`. */
export function badgeOf(meta: ProjectMeta, userId: string): SyncBadge {
  const link = meta.remote;
  if (!link) return 'device';
  if (link.userId !== userId) return 'other-account';
  return revisionOf(meta) > link.syncedLocalRevision ? 'unsynced' : 'synced';
}

/** The account's projects that no local project of the same account is linked to: in the account only. */
export function accountOnly(local: readonly ProjectMeta[], remote: readonly ProjectSummary[], userId: string): ProjectSummary[] {
  const linked = new Set(local.filter((meta) => meta.remote?.userId === userId).map((meta) => meta.remote!.projectId));
  return remote.filter((project) => !linked.has(project.id));
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** When a deleted project went, and that its storage counts until it is removed for good, if that is planned. */
export function trashNote(entry: DeletedProject, now = Date.now()): string {
  const counts = entry.purgeAt === null
    ? 'It is not set to be removed for good, and counts toward your storage.'
    : `It still counts toward your storage until it is removed for good on ${day(entry.purgeAt)}.`;
  return `Deleted ${describeAge(Date.parse(entry.deletedAt), now)}. ${counts}`;
}

/**
 * What a restore says. pb-api restores a project into no site when its owner is no longer in the one it was in
 * (left, removed, or the site was deleted), which is said plainly: it is no longer shared.
 */
export function restoredMessage(entry: DeletedProject, restored: { siteId: string | null }): string {
  return entry.siteId !== null && restored.siteId === null
    ? `Restored ${entry.name} as your own project: you are no longer in the site it was in, so it is no longer shared.`
    : `Restored ${entry.name} to your account.`;
}

/**
 * Wraps a read so that only the latest call's answer, or failure, is handed on: an older one, settled late, is
 * undefined.
 */
export function latest<T>(read: () => Promise<T>): () => Promise<T | undefined> {
  let calls = 0;
  return async () => {
    const call = ++calls;
    try {
      const answer = await read();
      return call === calls ? answer : undefined;
    } catch (error) {
      if (call === calls) throw error;
      return undefined;
    }
  };
}
