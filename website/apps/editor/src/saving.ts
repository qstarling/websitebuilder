/**
 * Saving the open project to the browser's storage: a moment after typing pauses, before the tab
 * closes, and never silently over what another tab saved or deleted. Opening projects is
 * `projects-menu.ts`; the storage format is `projects.ts`.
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
const STORAGE_FULL_MESSAGE = 'Not saved: the browser’s storage is full or unavailable';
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
}

export function createSaving(deps: SavingDeps) {
  const { store } = deps;
  /**
   * Set when the open project changed under this tab: another tab deleted it, or saved newer work.
   * Saves are refused until the person picks what to keep, so neither tab's work is lost silently.
   */
  const [conflict, setConflict] = createSignal<'deleted' | 'newer' | null>(null);
  /** The open project's revision as this tab last read or wrote it. */
  let savedRevision = revisionOf(deps.project());

  const savedStatus = () => (deps.persistent ? 'All changes saved' : 'Saved until this tab closes');

  /** Marks `meta` (at its current revision) as what this tab has saved, and says so. */
  function markSaved(meta: ProjectMeta) {
    savedRevision = revisionOf(meta);
    setConflict(null);
    deps.setStatus(savedStatus());
    deps.refreshProjects();
  }

  /**
   * Writes the open project to storage. Called through `saver`, not on every keystroke. Refuses
   * (and says why) when another tab deleted the project or saved newer work, unless `overwrite`.
   */
  function save(overwrite = false) {
    try {
      const result = store.save(deps.project().id, deps.document(), overwrite ? undefined : savedRevision);
      if (result.status === 'saved') {
        savedRevision = result.revision;
        setConflict(null);
        deps.setStatus(savedStatus());
        deps.refreshProjects();
      } else if (deps.project().id === UNSAVED_PROJECT_ID) {
        deps.setStatus(STORAGE_FULL_MESSAGE);
      } else {
        markConflict(result.status === 'deleted' ? 'deleted' : 'newer');
      }
    } catch {
      deps.setStatus(STORAGE_FULL_MESSAGE);
    }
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
    markSaved(meta);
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
    if (!saver.pending() && !deps.busy() && conflict() === null && loadNewerVersion()) return;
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
    window.addEventListener('storage', onStorage);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flushIfHidden);
    onCleanup(() => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flushIfHidden);
      saver.flush();
    });
  });

  return {
    conflict,
    /** Saves a moment after the last call, so typing is not written on every keystroke. */
    schedule: saver.schedule,
    flush: saver.flush,
    cancel: saver.cancel,
    /** Called when a project opens: it is saved as it is. */
    opened: markSaved,
    /** "Load newer version" after a conflict; if there is none to load any more, the project was deleted. */
    loadNewer() {
      if (!loadNewerVersion()) markConflict('deleted');
    },
    /** "Keep this tab's version" after a conflict: saves it over what the other tab wrote. */
    keepThisVersion() {
      saver.cancel();
      if (conflict() === 'deleted') deps.createProject(deps.project().name, deps.document());
      else save(true);
    },
  };
}
