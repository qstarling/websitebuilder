/**
 * Saving the open project to the browser's storage: a moment after typing pauses, before the tab
 * closes, and never silently over what another tab saved or deleted. Opening projects is
 * `projects-menu.ts`; the storage format is `projects.ts`.
 *
 * When the storage is full, the edits stay in this tab (the open document is the editor's own),
 * the editor says so until a save works again, a copy of the project is downloaded once, and
 * closing the tab asks first. An IndexedDB store to fall back on would not fit behind
 * `ProjectStore`: it answers synchronously, and other tabs hear of its writes through `storage`
 * events, which IndexedDB has neither of.
 */

import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { debounce } from './editor-state';
import {
  INDEX_KEY,
  PROJECT_KEY_PREFIX,
  UNSAVED_PROJECT_ID,
  memoryStorage,
  revisionOf,
  type ProjectMeta,
  type ProjectStore,
  type StorageLike,
} from './projects';

/** How long typing must pause before the document is written to localStorage. */
const SAVE_DELAY_MS = 400;
const STORAGE_FULL_MESSAGE = 'Not saved: the browser’s storage is full or unavailable. Your changes are kept in this tab';
const DELETED_ELSEWHERE_MESSAGE = 'Not saved: this project was deleted in another tab';
const NEWER_ELSEWHERE_MESSAGE = 'Not saved: another tab saved newer changes to this project';

/**
 * localStorage, or a stand-in that lasts until the tab closes when the browser refuses storage
 * (some private modes, or blocked site data). `persistent` says which one it is.
 */
export function openStorage(): { storage: StorageLike; persistent: boolean } {
  try {
    const storage = window.localStorage;
    const probe = 'portfolio-builder-probe';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return { storage, persistent: true };
  } catch {
    return { storage: memoryStorage(), persistent: false };
  }
}

export interface SavingDeps {
  store: ProjectStore;
  persistent: boolean;
  project: Accessor<ProjectMeta>;
  document: Accessor<SiteDocument>;
  setStatus(status: string): void;
  /** Reads the project list again, after this tab or another wrote to it. */
  refreshProjects(): void;
  /** Saves `doc` as a new project and opens it. */
  createProject(name: string, doc: SiteDocument): void;
  /** Shows another tab's newer version of the open project, keeping this one an Undo away. */
  replaceDocument(doc: SiteDocument): void;
  /** While true (a drag in progress), another tab's work is not loaded over this one. */
  busy(): boolean;
  /** Downloads the open project as JSON: done once when the storage fills up, so a copy is safe on disk. */
  downloadCopy(): void;
  /** Called after every save this tab made, with the project's revision: where `sync.ts` hears of new work. */
  onSaved?(revision: number): void;
}

/**
 * Why saving or syncing stopped for the open project: another tab deleted it or saved newer work (`deleted`,
 * `newer`), or the account's copy moved on or went (`remote-newer`, `remote-deleted`). A remote conflict stops only
 * syncing: this device keeps saving, so the work is never only in the tab.
 */
export type SaveConflict = 'deleted' | 'newer' | 'remote-newer' | 'remote-deleted';

/** What the conflict banner's buttons do for a remote conflict; `sync.ts` supplies them with the conflict. */
export interface RemoteConflictActions {
  loadNewer(): void;
  keepThisVersion(): void;
}

const isRemote = (kind: SaveConflict | null) => kind?.startsWith('remote-') === true;

export function createSaving(deps: SavingDeps) {
  const { store } = deps;
  /**
   * Set when the open project changed under this tab (see SaveConflict). Over another tab, saves are refused until
   * the person picks what to keep, so neither tab's work is lost silently.
   */
  const [conflict, setConflict] = createSignal<SaveConflict | null>(null);
  let remoteActions: RemoteConflictActions | null = null;
  /** Whether saving stopped over another tab on this device (not over the account's copy, which stops only syncing). */
  const tabConflict = () => conflict() !== null && !isRemote(conflict());
  /** How the account's copy stands ("Synced"), shown after the local status; null when there is no account. */
  const [syncStatus, setSyncStatus] = createSignal<string | null>(null);
  /** Set while the last save failed for want of storage: the open project's edits are only in this tab. */
  const [storageFull, setStorageFull] = createSignal(false);
  /** Whether a copy was downloaded since the storage last filled up, so each time it fills gives one download. */
  let copied = false;
  /** The open project's revision as this tab last read or wrote it. */
  let savedRevision = revisionOf(deps.project());

  const savedStatus = () => {
    const local = deps.persistent ? 'All changes saved' : 'Saved until this tab closes';
    const sync = syncStatus();
    return sync === null ? local : `${local} · ${sync}`;
  };

  /** Marks `revision` of the open project as what this tab has saved, and says so. */
  function markSaved(revision: number) {
    savedRevision = revision;
    if (!isRemote(conflict())) setConflict(null);
    setStorageFull(false);
    copied = false;
    deps.setStatus(savedStatus());
    deps.refreshProjects();
    deps.onSaved?.(revision);
  }

  /**
   * Writes the open project to storage. Called through `saver`, not on every keystroke. Refuses
   * (and says why) when another tab deleted the project or saved newer work, unless `overwrite`.
   */
  function save(overwrite = false) {
    try {
      const result = store.save(deps.project().id, deps.document(), overwrite ? undefined : savedRevision);
      if (result.status === 'saved') markSaved(result.revision);
      else if (deps.project().id === UNSAVED_PROJECT_ID) markStorageFull();
      else markConflict(result.status === 'deleted' ? 'deleted' : 'newer');
    } catch {
      markStorageFull();
    }
  }

  /** A save failed for want of storage: says so, and keeps a copy on disk the first time. */
  function markStorageFull() {
    setStorageFull(true);
    deps.setStatus(STORAGE_FULL_MESSAGE);
    if (copied) return;
    copied = true;
    deps.downloadCopy();
  }
  const saver = debounce(() => save(), SAVE_DELAY_MS);

  function markConflict(kind: 'deleted' | 'newer') {
    setConflict(kind);
    deps.setStatus(kind === 'deleted' ? DELETED_ELSEWHERE_MESSAGE : NEWER_ELSEWHERE_MESSAGE);
  }

  /**
   * Shows what another tab saved to the open project. The version it replaces stays one Undo away.
   * Returns false when the stored project is missing or does not load.
   */
  function loadNewerVersion(): boolean {
    const meta = store.get(deps.project().id);
    const doc = meta ? store.load(meta.id) : null;
    if (!meta || !doc) return false;
    saver.cancel();
    deps.replaceDocument(doc);
    markSaved(revisionOf(meta));
    return true;
  }

  /**
   * After another tab wrote to storage: notices when the open project was deleted there or saved
   * with newer work. Newer work replaces this tab's view when this tab has nothing unsaved;
   * otherwise saving stops and the person chooses which version to keep.
   */
  function checkOpenProject() {
    const id = deps.project().id;
    if (id === UNSAVED_PROJECT_ID) return;
    const meta = store.get(id);
    if (!meta) {
      markConflict('deleted');
      return;
    }
    if (revisionOf(meta) === savedRevision) return;
    if (!saver.pending() && !deps.busy() && !tabConflict() && loadNewerVersion()) return;
    markConflict('newer');
  }

  onMount(() => {
    // Another tab added, renamed, deleted or saved a project. A null key means storage was cleared.
    const onStorage = (event: StorageEvent) => {
      if (event.key === INDEX_KEY || event.key === null) deps.refreshProjects();
      if (event.key === INDEX_KEY || event.key === null || event.key === PROJECT_KEY_PREFIX + deps.project().id) checkOpenProject();
    };
    // Nothing typed is lost when the tab closes or goes to the background before the delay ends.
    const flush = () => saver.flush();
    const flushIfHidden = () => { if (document.visibilityState === 'hidden') saver.flush(); };
    // Edits that only this tab holds are lost with it: the browser asks before closing.
    const holdIfUnsaved = (event: BeforeUnloadEvent) => {
      saver.flush();
      if (storageFull()) event.preventDefault();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('beforeunload', holdIfUnsaved);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flushIfHidden);
    onCleanup(() => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('beforeunload', holdIfUnsaved);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flushIfHidden);
      saver.flush();
    });
  });

  return {
    conflict,
    storageFull,
    syncStatus,
    /** Shows how the account's copy stands beside the local status, once nothing local needs saying. */
    setSyncStatus(text: string | null) {
      setSyncStatus(text);
      if (!saver.pending() && !storageFull() && !tabConflict()) deps.setStatus(savedStatus());
    },
    /**
     * Shows (or, with null, clears) a conflict with the account's copy. A conflict between tabs on this device
     * comes first: it is not replaced, since its banner is what keeps the work from being lost.
     */
    setRemoteConflict(kind: 'remote-newer' | 'remote-deleted' | null, actions: RemoteConflictActions | null = null) {
      if (tabConflict()) return;
      remoteActions = actions;
      setConflict(kind);
    },
    /**
     * Whether the tab holds edits that are not in storage: a save that failed for want of room, one held back by a
     * conflict with another tab, or one still waiting for typing to pause.
     */
    unsaved: () => storageFull() || tabConflict() || saver.pending(),
    /** "Save again" once the storage has room: saves now, without waiting for another edit. */
    retry: () => {
      saver.cancel();
      save();
    },
    /** Saves a moment after the last call, so typing is not written on every keystroke. */
    schedule: saver.schedule,
    flush: saver.flush,
    cancel: saver.cancel,
    /** Called when a project opens: it is saved as it is, and whatever the last one conflicted with is forgotten. */
    opened(meta: ProjectMeta) {
      remoteActions = null;
      setConflict(null);
      markSaved(revisionOf(meta));
    },
    /** "Load newer version" after a conflict; if there is none to load any more, the project was deleted. */
    loadNewer() {
      if (isRemote(conflict())) remoteActions?.loadNewer();
      else if (!loadNewerVersion()) markConflict('deleted');
    },
    /** "Keep this tab's version" after a conflict: saves it over what the other tab wrote. */
    keepThisVersion() {
      if (isRemote(conflict())) {
        remoteActions?.keepThisVersion();
        return;
      }
      saver.cancel();
      if (conflict() === 'deleted') deps.createProject(deps.project().name, deps.document());
      else save(true);
    },
  };
}
