/**
 * Recently deleted local projects: a deleted project's document and metadata wait in the device's IndexedDB
 * (local-vault.ts) for 30 days, the same as the account keeps a deleted project, so a delete can be undone. Pure
 * rules here; local-safety.ts applies them.
 */

import type { ProjectMeta } from './projects';

export const TRASH_DAYS = 30;
const DAY_MS = 86_400_000;

/** A deleted project, as it was when deleted. */
export interface TrashEntry {
  meta: ProjectMeta;
  json: string;
  deletedAt: number;
}

/** When the entry is removed for good. */
export const purgeAt = (entry: TrashEntry): number => entry.deletedAt + TRASH_DAYS * DAY_MS;

/** Whether the entry is due to be removed for good at `now`: it is no longer listed or restored, swept or not. */
export const isExpired = (entry: TrashEntry, now: number): boolean => purgeAt(entry) <= now;

/** Whether the project is in the list already: another tab restored it before this one did. */
export const alreadyRestored = (meta: ProjectMeta, projects: readonly ProjectMeta[]): boolean =>
  projects.some((project) => project.id === meta.id && project.createdAt === meta.createdAt);
