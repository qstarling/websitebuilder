/**
 * The Projects menu's state: the list of projects and what is being renamed or deleted in it, and
 * the actions that open, create, rename, copy, delete and restore projects. Opening a project is the
 * editor's job (`openInEditor`), since it resets the whole workspace.
 */

import { createSignal, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import type { LocalSafety, TrashMenu } from './local-safety';
import type { Notices } from './notices';
import type { ProjectMeta, ProjectStore } from './projects';
import { makeBlankDocument, makeStarterDocument } from './starter-documents';

export interface ProjectsMenuDeps {
  store: ProjectStore;
  /** The open project. */
  project: Accessor<ProjectMeta>;
  /** Replaces the open project's metadata (after another tab or this menu renamed it). */
  setProject(meta: ProjectMeta): void;
  /** Writes edits still waiting for the save delay; false when the tab still holds edits that are not in storage. */
  flushSave(): boolean;
  /** Drops a pending save without writing it. */
  cancelSave(): void;
  /** Shows `doc` as the open project, with a clean slate. */
  openInEditor(meta: ProjectMeta, doc: SiteDocument): void;
  /** Forgets what the editor keeps beside a project deleted for good (its site address). */
  forgetProject(id: string): void;
  /** Recently deleted and earlier versions, once loaded; null while not, or where the browser cannot keep them. */
  safety: Accessor<LocalSafety | null | undefined>;
  notices: Notices;
}

export type ProjectsMenu = ReturnType<typeof createProjectsMenu>;

export function createProjectsMenu(deps: ProjectsMenuDeps) {
  const { store, project } = deps;
  const [projects, setProjects] = createSignal<ProjectMeta[]>(store.list());
  const [isOpen, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  /** The project whose name is being edited, and the one waiting for a second Delete press. */
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);

  /** Reads the list again, and the open project's name, which another tab may have changed. */
  function refresh() {
    setProjects(store.list());
    const current = store.get(project().id);
    if (current && current.name !== project().name) deps.setProject(current);
  }

  function show() {
    refresh();
    setError(null);
    setOpen(true);
  }

  /** Clears what the menu was in the middle of; called when another project opens. */
  function reset() {
    setRenaming(null);
    setConfirmDelete(null);
    setError(null);
  }

  function openProject(id: string) {
    if (id === project().id) {
      setOpen(false);
      return;
    }
    deps.flushSave();
    const meta = store.get(id);
    const doc = meta ? store.load(id) : null;
    if (!meta || !doc) {
      setError('That project could not be opened: its saved data is missing or damaged.');
      refresh();
      return;
    }
    deps.openInEditor(meta, doc);
    setOpen(false);
  }

  /** Creates a project, saves it, and opens it. Returns false (and says why) when it cannot be saved. */
  function createProject(name: string, doc: SiteDocument): boolean {
    deps.flushSave();
    try {
      deps.openInEditor(store.create(name, doc), doc);
      return true;
    } catch {
      setError('The new project could not be saved: the browser’s storage is full or unavailable.');
      return false;
    }
  }

  function newProject(kind: 'blank' | 'sample') {
    if (createProject(kind === 'blank' ? 'Untitled project' : 'Sample portfolio', kind === 'blank' ? makeBlankDocument() : makeStarterDocument())) {
      setOpen(false);
    }
  }

  function renameProject(id: string, name: string) {
    setRenaming(null);
    try {
      store.rename(id, name);
    } catch {
      setError('The name could not be saved: the browser’s storage is full or unavailable.');
    }
    refresh();
  }

  function duplicateProject(id: string) {
    // The copy should include edits still waiting to be saved.
    if (id === project().id) deps.flushSave();
    try {
      if (!store.duplicate(id)) setError('That project could not be copied: its saved data is missing or damaged.');
    } catch {
      setError('The copy could not be saved: the browser’s storage is full or unavailable.');
    }
    refresh();
  }

  /**
   * Deletes a project: into Recently deleted, an Undo away, where the device keeps one; else after a second, confirming
   * press, for good. Deleting the open one opens the next.
   */
  async function deleteProject(id: string) {
    // What is kept in Recently deleted is what storage holds: edits this tab could not save would not be in it.
    const saved = id !== project().id || deps.flushSave();
    const safety = deps.safety();
    const meta = store.get(id);
    if (confirmDelete() === id) {
      removeProject(id);
      deps.forgetProject(id);
    } else if (safety && meta) await safety.moveToTrash(trashMenu, meta, saved);
    else setConfirmDelete(id);
  }

  /** Removes a project from this device. Removing the open one opens the next. */
  function removeProject(id: string) {
    setConfirmDelete(null);
    const wasOpen = id === project().id;
    if (wasOpen) deps.cancelSave();
    store.remove(id);
    refresh();
    if (!wasOpen) return;
    for (const meta of store.list()) {
      const doc = store.load(meta.id);
      if (doc) {
        deps.openInEditor(meta, doc);
        return;
      }
    }
    createProject('Untitled project', makeBlankDocument());
  }

  const trashMenu: TrashMenu = {
    notices: deps.notices,
    isOpen,
    refresh,
    remove: removeProject,
    refuse(message, id) {
      setError(message);
      setConfirmDelete(id);
    },
    focus: (selector) => queueMicrotask(() => document.querySelector<HTMLElement>(selector)?.focus()),
  };

  return {
    projects,
    isOpen,
    error,
    renaming,
    setRenaming,
    confirmDelete,
    setConfirmDelete,
    refresh,
    show,
    close: () => setOpen(false),
    reset,
    openProject,
    createProject,
    newProject,
    renameProject,
    duplicateProject,
    deleteProject,
    /** Puts a project from Recently deleted back in the list. */
    restoreFromTrash: (id: string) => deps.safety()?.restoreInto(trashMenu, id),
    safety: deps.safety,
  };
}
