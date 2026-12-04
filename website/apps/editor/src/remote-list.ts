/**
 * The Projects dialog's view of what is where: each local project's sync badge, and the account's projects this
 * device does not have. Pure, so it is tested without a browser.
 */

import type { ProjectSummary } from './api/remote-projects';
import { revisionOf, type ProjectMeta } from './projects';

export type SyncBadge = 'device' | 'synced' | 'unsynced' | 'other-account';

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
