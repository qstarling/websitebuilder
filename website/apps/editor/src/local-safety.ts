/**
 * The editor's local safety net: earlier versions of the projects not being synced with an account, and Recently deleted.
 * Loaded after start-up (when the editor is idle, or at the first save), so none of it is in the first chunk. Keeping
 * a version runs after the localStorage save has landed and catches all its failures, so it can never cost a save.
 */

import { createSignal } from 'solid-js';
import { alreadyRestored, isExpired, purgeAt } from './local-trash';
import { openVault, type Vault } from './local-vault';
import { POLICY, due, isQuotaError, planVersions, withRoom, type VersionInfo } from './local-versions';
import { NOTICE_MS, UNDO_NOTICE_MS, type Notices } from './notices';
import type { ProjectMeta, ProjectStore } from './projects';

export interface SafetyOptions {
  now?(): number;
  /** How old the newest version must be before a save keeps another. */
  interval: number;
  /** Forgets what the editor keeps beside a project removed for good (its publishing settings). */
  forget(id: string): void;
}

/** What deleting into Recently deleted, and restoring from it, needs from the Projects menu (projects-menu.ts). */
export interface TrashMenu {
  notices: Notices;
  isOpen(): boolean;
  refresh(): void;
  /** Removes the project from this device; removing the open one opens the next. */
  remove(id: string): void;
  /** Says why the project could not be kept in Recently deleted, and asks before deleting it for good. */
  refuse(message: string, id: string): void;
  /** Focuses `selector`'s element, once the change is drawn. */
  focus(selector: string): void;
}

/** A project in Recently deleted, as the list shows it. */
export interface DeletedProject {
  meta: ProjectMeta;
  deletedAt: number;
  purgeAt: number;
}

export type LocalSafety = ReturnType<typeof createLocalSafety>;

export function createLocalSafety(vault: Vault, store: ProjectStore, options: SafetyOptions) {
  const now = options.now ?? Date.now;
  /** Set while versions cannot be kept because the browser's storage is full. */
  const [paused, setPaused] = createSignal(false);
  let queue = Promise.resolve();
  /** Runs `task` after the ones before it, so two saves close together do not both find a version due. */
  function serial(task: () => Promise<void>): Promise<void> {
    queue = queue.then(task).catch((error: unknown) => console.warn('Earlier versions could not be kept.', error));
    return queue;
  }
  const prune = async () => vault.dropVersions(planVersions(await vault.listVersions(), now(), POLICY));

  async function keepNow(id: string, json: string, force: boolean) {
    if (!store.get(id)) return;
    const newest = (await vault.listVersions(id)).at(-1);
    if (!due(newest, now(), force ? 0 : options.interval)) return;
    if (newest && (await vault.getVersion(newest.key)) === json) return;
    try {
      await withRoom(vault, () => vault.addVersion(id, now(), json));
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      setPaused(true);
      return;
    }
    setPaused(false);
    await prune();
  }

  /** Keeps a project about to be deleted; rejects when it could not be kept, and it must then not be removed. */
  const trash = (meta: ProjectMeta, json: string) => withRoom(vault, () => vault.putTrash({ meta, json, deletedAt: now() }));

  /**
   * Puts a deleted project back, and says how. Null when there is nothing left to restore. Rejects when the project
   * cannot be written back, keeping its entry. An entry that cannot be emptied once the project is back stays listed,
   * and restoring it again only empties it.
   */
  async function restore(id: string): Promise<{ meta: ProjectMeta; message: string } | null> {
    const entry = await vault.getTrash(id);
    if (!entry || isExpired(entry, now())) return null;
    const meta = alreadyRestored(entry.meta, store.list()) ? store.get(id)! : store.restore(entry.meta, entry.json);
    await vault.dropTrash([id]).catch((error: unknown) => console.warn('A restored project is still listed in Recently deleted.', error));
    const message = meta.name === entry.meta.name ? `Restored ${meta.name}.` : `Restored ${entry.meta.name} as ${meta.name}.`;
    return { meta, message };
  }

  /**
   * Restores a project into the menu's list and says so. Focus goes to its row, or to the Projects button when the
   * dialog is closed (an Undo in the notice).
   */
  async function restoreInto(menu: TrashMenu, id: string) {
    try {
      const restored = await restore(id);
      menu.refresh();
      if (!restored) return;
      menu.notices.show({ tone: 'info', message: restored.message }, NOTICE_MS);
      menu.focus(menu.isOpen() ? `[data-project-id="${restored.meta.id}"] button:not(:disabled)` : '.project-switcher');
    } catch {
      menu.notices.show({ tone: 'error', message: 'That project could not be restored: the browser’s storage is full or unavailable.' });
    }
  }

  return {
    paused,
    /**
     * Keeps `json`, the project as saved, as a version when one is due; `force` before something replaces the whole
     * document. The editor calls it only while the project is not being synced, which has the account's history then.
     * Never rejects.
     */
    keep: (id: string, json: string, force = false) => serial(() => keepNow(id, json, force)),
    /** The project's versions, newest first. */
    versions: async (id: string): Promise<VersionInfo[]> => (await vault.listVersions(id)).reverse(),
    versionText: (key: number) => vault.getVersion(key),
    /** What can be restored, the newest deletion first, with when each is removed for good. */
    async deleted(): Promise<DeletedProject[]> {
      return (await vault.listTrash())
        .filter((entry) => !isExpired(entry, now()))
        .sort((a, b) => b.deletedAt - a.deletedAt)
        .map((entry) => ({ meta: entry.meta, deletedAt: entry.deletedAt, purgeAt: purgeAt(entry) }));
    },
    trash,
    restore,
    /**
     * Keeps a project in Recently deleted, then removes it, with an Undo; focus goes to Recently deleted, where it went.
     * When it cannot be kept, or `saved` is false (the tab holds edits that storage, and so the kept copy, would not),
     * it stays, and the menu asks before deleting it for good.
     */
    async moveToTrash(menu: TrashMenu, meta: ProjectMeta, saved = true) {
      const refuse = () => menu.refuse(`${meta.name} could not be moved to Recently deleted, so deleting it cannot be undone. Delete it for good, or keep it.`, meta.id);
      if (!saved) return refuse();
      let json = store.json(meta.id) ?? '';
      try {
        // Another tab can save the project while it is being kept: it is kept again until what is kept is what goes.
        for (let kept: string | null = null; kept !== json; json = store.json(meta.id) ?? json) {
          await trash(store.get(meta.id) ?? meta, json);
          kept = json;
        }
      } catch {
        return refuse();
      }
      menu.remove(meta.id);
      const kept = meta.remote ? ' It stays in your account.' : '';
      const undo = { label: 'Undo', run: () => void restoreInto(menu, meta.id) };
      menu.notices.show({ tone: 'info', message: `Moved ${meta.name} to Recently deleted.${kept}`, action: undo }, UNDO_NOTICE_MS);
      menu.focus('.recently-deleted summary');
    },
    restoreInto,
    /**
     * Removes expired entries for good, with the versions of projects neither on the device nor in Recently deleted,
     * and versions past the policy even when no save came to prune them.
     */
    sweep: () => serial(async () => {
      // Versions are read first and the trash last, so a project moved to Recently deleted meanwhile is in one list.
      const versions = await vault.listVersions();
      const kept = new Set(store.list().map((meta) => meta.id));
      const entries = await vault.listTrash();
      const gone = entries.filter((entry) => isExpired(entry, now())).map((entry) => entry.meta.id);
      await vault.dropTrash(gone);
      // An entry whose project is back (its entry outlived a restore) leaves that project's settings be.
      gone.filter((id) => !store.get(id)).forEach(options.forget);
      for (const entry of entries) if (!gone.includes(entry.meta.id)) kept.add(entry.meta.id);
      await vault.dropVersions([...planVersions(versions, now(), POLICY), ...versions.filter((v) => !kept.has(v.projectId)).map((v) => v.key)]);
    }),
  };
}

/**
 * In development only, `globalThis.__pbVersionIntervalMs` shortens the time between versions, so the browser tests
 * need not wait 10 minutes. Production builds drop this, as `import.meta.env.DEV` is false there.
 */
function versionInterval(): number {
  const interval = import.meta.env.DEV ? (globalThis as { __pbVersionIntervalMs?: unknown }).__pbVersionIntervalMs : undefined;
  return typeof interval === 'number' ? interval : POLICY.interval;
}

let opened: Promise<LocalSafety | null> | undefined;

/** The device's safety net, opened once and swept as it opens; null when this browser gives the editor no IndexedDB. */
export function getSafety(store: ProjectStore, forget: (id: string) => void): Promise<LocalSafety | null> {
  opened ??= openVault().then((vault) => {
    if (!vault) return null;
    const safety = createLocalSafety(vault, store, { interval: versionInterval(), forget });
    void safety.sweep();
    return safety;
  });
  return opened;
}
