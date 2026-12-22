/**
 * The editor: wires the open project's state (`history.ts`, `selection.ts`, `saving.ts`) to the
 * canvas, the panels and the dialogs, and lays them out. What each part does lives in its module.
 */

import { For, Show, createComponent, createEffect, createMemo, createSignal, getOwner, on, onCleanup, onMount, runWithOwner, untrack } from 'solid-js';
import { serializeDocument, type Page, type SiteDocument } from '@portfolio-blog/document';
import { apiPath } from './api/endpoint';
import { createAssetState } from './asset-state';
import { CanvasView, ViewportControls, type PreviewWidth } from './Canvas';
import { createCanvas } from './canvas-state';
import { componentName, instancesOf } from './components';
import { PanelBoundary, reportUncaughtErrors, setCrashState } from './crash';
import { ContentProperties, ContentWorkspace, type CommitCheck, type ContentEditorApi } from './ContentEditor';
import { ADDABLE, createEditorActions } from './editor-actions';
import { describeIssues } from './editor-state';
import { NOT_A_NUMBER_MESSAGE, createFieldErrors } from './field-errors';
import { createDocumentHistory } from './history';
import { ImportDialog } from './ImportDialog';
import { createImportState, exportDocument } from './import-export';
import type { LocalSafety } from './local-safety';
import { NOTICE_MS, NoticeArea, createNotices, createRemovalNotices } from './notices';
import { ComponentProperties, ElementProperties, PageProperties, type InspectorApi } from './Inspector';
import { createInspectorEdits } from './inspector-state';
import { createShortcutHandler } from './keyboard';
import { ProjectSwitcher, ProjectsDialog } from './ProjectsMenu';
import { OnDemandPanel, onDemand } from './on-demand';
import { createProjectsMenu } from './projects-menu';
import { ProjectStore, openInitialProject, type ProjectMeta } from './projects';
import type { Platform } from './platform';
import { forgetPublishing } from './publish-keys';
import type { PublishState } from './publish-state';
import type { PublishDialog } from './PublishDialog';
import { createSaving, openStorage, type SaveConflict } from './saving';
import { createSelection } from './selection';
import { timelineOpen } from './timeline-dock-state';
import { Sidebar } from './Sidebar';
import { insertionPoint } from './tree-editing';
import { createVectorEditor } from './vector-state';
import { VectorToolbar } from './VectorToolbar';
import { makeStarterDocument } from './starter-documents';

/** What the conflict banner says about each conflict. */
const CONFLICT_MESSAGES: Record<SaveConflict, string> = {
  deleted: 'This project was deleted in another tab, so changes here are not being saved.',
  newer: 'Another tab saved newer changes to this project, so changes here are not being saved.',
  'remote-newer': 'Your account has a newer version of this project, so changes here are saved on this device but not synced.',
  'remote-deleted': 'This project was deleted from your account, so changes here are saved on this device only.',
};

/** The theme editor, fetched the first time the Theme tab opens. */
const themeEditor = onDemand(() => import('./ThemeEditor').then((module) => module.ThemeEditor), 'The theme editor');
/** The right panel's tabs, each named by its id: the selection's properties, the theme, and the site's header, footer and links. */
const RIGHT_TABS = ['properties', 'theme', 'site'] as const;
type RightTab = (typeof RIGHT_TABS)[number];

/** The Site tab, fetched the first time it opens. */
const sitePanel = onDemand(() => import('./SitePanel').then((module) => module.SitePanel), 'The site settings');
/** The Timeline dock, fetched the first time it opens. */
const timelineDock = onDemand(() => import('./TimelineDock').then((module) => module.TimelineDock), 'The motion timeline');
/** A local project's earlier versions, fetched the first time they are opened. */
const localHistory = onDemand(() => import('./LocalHistoryDialog').then((module) => module.default), 'The earlier versions');
/** The dialog that adds a locked block, fetched with the puzzle code the first time it opens. */
const lockDialog = onDemand(() => import('./LockDialog').then((module) => module.default), 'The locked content tools');

export default function App() {
  const { storage, persistent } = openStorage();
  const store = new ProjectStore(storage);
  const initial = openInitialProject(store, () => ({ name: 'My site', doc: makeStarterDocument() }));
  const [project, setProject] = createSignal<ProjectMeta>(initial.meta);
  const [status, setStatus] = createSignal('All changes saved');
  const [previewWidth, setPreviewWidth] = createSignal<PreviewWidth>('desktop');
  /** Which panel the right side shows: the selection's properties, the theme, or the site's header, footer and links. */
  const [rightPanel, setRightPanel] = createSignal<RightTab>('properties');
  const fields = createFieldErrors();
  /** Whether a 3D element's view (a dialog of the scene panel's own) is open. */
  const [sceneDialogOpen, setSceneDialogOpen] = createSignal(false);
  /** The id of the locked block being added, while its dialog is open. */
  const [addingLock, setAddingLock] = createSignal<string | null>(null);
  const notices = createNotices();
  /** The account side (platform.tsx), once loaded: only when the page names an account server. */
  const [platform, setPlatform] = createSignal<Platform | null>(null);
  /** Whether the open project is being synced, and so has the account's history rather than the device's versions. */
  const synced = () => platform()?.synced() === true;
  const forget = (id: string) => forgetPublishing(storage, id);
  /** Earlier versions and Recently deleted (local-safety.ts), once loaded; null where this browser cannot keep them. */
  const [safety, setSafety] = createSignal<LocalSafety | null>();
  let safetyLoad: Promise<LocalSafety | null> | undefined;
  /** Loads the safety net once: when the editor is idle after starting, or at the first save, whichever is first. */
  function loadSafety() {
    safetyLoad ??= (persistent ? import('./local-safety').then((module) => module.getSafety(store, forget)) : Promise.resolve(null))
      .catch(() => null)
      .then((loaded) => {
        setSafety(loaded);
        return loaded;
      });
    return safetyLoad;
  }
  onMount(() => {
    const load = () => void loadSafety();
    if ('requestIdleCallback' in window) requestIdleCallback(load);
    else setTimeout(load, 1000);
  });
  const [historyOpen, setHistoryOpen] = createSignal(false);

  // The parts below refer to each other (a commit schedules a save, a save refreshes the projects
  // menu, opening a project resets them all), so some are reached through closures made before they exist.
  const doc = createDocumentHistory({
    initial: initial.doc,
    setStatus,
    changed: () => saving.schedule(),
    busy: () => canvas.dragging() || vector.busy(),
    shown: (shown) => sel.keepValid(shown),
  });
  const { document, tryCommit, commit } = doc;
  const sel = createSelection(document, () => fields.set(null));
  const activePage = createMemo<Page | undefined>(() => document().pages[sel.activePageId()]);
  const owner = getOwner();
  /** Publishing (its state, its dialog and the publishing engine), fetched the first time the site is published. */
  const [publishing, setPublishing] = createSignal<{ state: PublishState; Dialog: typeof PublishDialog } | null>(null);
  /** The signed-in account's sites and tokens, for publishing and uploads (account-hosting.ts). */
  const account = () => platform()?.hosting() ?? null;
  let publishButton: HTMLButtonElement | undefined;
  let publishingLoad: Promise<{ state: PublishState; Dialog: typeof PublishDialog }> | null = null;
  function loadPublishing() {
    publishingLoad ??= Promise.all([import('./publish-state'), import('./PublishDialog')]).then(([state, dialog]) => {
      const loaded = { state: runWithOwner(owner, () => state.createPublishState({ storage, document, project, setStatus, account, publishButton: () => publishButton }))!, Dialog: dialog.PublishDialog };
      setPublishing(loaded);
      return loaded;
    });
    // A failed load is tried again on the next Publish.
    publishingLoad.catch(() => { publishingLoad = null; });
    return publishingLoad;
  }
  const publish = () => loadPublishing().then(
    (loaded) => loaded.state.publish(),
    () => setStatus('Publish failed: the publishing tools could not be loaded. Check your connection and try again.'),
  );
  const menu = createProjectsMenu({
    store,
    project,
    setProject,
    flushSave: () => {
      saving.flush();
      return !saving.unsaved();
    },
    cancelSave: () => saving.cancel(),
    openInEditor,
    forgetProject: forget,
    safety,
    notices,
  });
  const saving = createSaving({
    store,
    persistent,
    project,
    document,
    setStatus,
    refreshProjects: menu.refresh,
    createProject: menu.createProject,
    replaceDocument: doc.replace,
    busy: () => canvas.dragging() || vector.busy(),
    downloadCopy: () => exportProject(),
    onSaved() {
      platform()?.saved();
      keepVersion(false);
    },
  });
  const removed = createRemovalNotices({ notices, document, undo: doc.undo });
  const actions = createEditorActions({ document, selection: sel, commit, setStatus, removed });
  const importing = createImportState({
    document,
    tryCommit(next) {
      keepVersion(true);
      return tryCommit(next);
    },
    replaced: (imported) => sel.reset(imported),
    createProject: menu.createProject,
    projectError: menu.error,
    setStatus,
  });

  /** Closes the open dialog, if there is one. */
  function closeDialog(): boolean {
    if (importing.isOpen()) importing.close();
    else if (menu.isOpen()) menu.close();
    else if (publishing()?.state.report()) publishing()!.state.close();
    else return false;
    return true;
  }
  const onKey = createShortcutHandler({
    closeDialog,
    // Any open <dialog> too (they are all modal): the image picker's, and others the editor does not track.
    dialogOpen: () =>
      importing.isOpen() || menu.isOpen() || Boolean(publishing()?.state.report()) || sceneDialogOpen() || platform()?.dialogOpen() === true
      || window.document.querySelector('dialog[open]') !== null,
    hasSelection: () => sel.selectedNodeId() !== null,
    clearSelection: () => sel.setSelectedNodeId(null),
    stopEditingComponent() {
      if (!sel.editingComponent()) return false;
      sel.stopEditingComponent();
      return true;
    },
    deleteSelected: actions.deleteSelectedNode,
    duplicateSelected: actions.duplicateSelected,
    undo: doc.undo,
    redo: doc.redo,
    // Only while the page canvas is showing: a post or project open in its place has no vectors to draw on.
    vectorKey: (event) => sel.contentSelection() === null && vector.key(event),
  });
  onMount(() => {
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });

  // Made before the canvas, which shows its drafts; what it needs from the canvas is reached when it is used.
  const vector = createVectorEditor({
    document,
    selectedNode: sel.selectedNode,
    setSelectedNodeId: sel.setSelectedNodeId,
    commit,
    setStatus,
    solver: () => canvas.solver(),
    insertAt: () => insertionPoint(document(), sel.selectedNodeId(), sel.insertionRoot()),
    originOf: (parentId) => canvas.originOfParent(parentId),
    breakpoint: () => canvas.breakpoint().name,
    confirm: (message) => window.confirm(message),
  });
  const canvas = createCanvas({
    document,
    viewOf: sel.viewOf,
    viewRoot: sel.viewRoot,
    editingComponent: sel.editingComponent,
    selectedNodeId: sel.selectedNodeId,
    setSelectedNodeId: sel.setSelectedNodeId,
    selectedNode: sel.selectedNode,
    commit,
    onKey,
    vector: {
      draft: vector.draft,
      pagePress: vector.pagePress,
      pageMove: vector.pageMove,
      pageUp: vector.pageUp,
      cancel: vector.cancel,
      editVector(id) {
        sel.setSelectedNodeId(id);
        vector.enter();
      },
    },
  });
  createEffect(on(sel.selectedNodeId, () => vector.selectedChanged(), { defer: true }));

  // Selecting an element or opening a post is asking to see its properties.
  createEffect(on([sel.selectedNodeId, sel.contentSelection], ([id, content]) => {
    if (id !== null || content !== null) setRightPanel('properties');
  }, { defer: true }));
  // An error belongs to the field it was shown beside; moving elsewhere clears it.
  createEffect(on([sel.selectedNodeId, sel.activePageId, sel.editingComponent], () => fields.set(null), { defer: true }));
  createEffect(() => { globalThis.document.title = `${project().name} · Portfolio Builder`; });

  /** Downloads the open document as JSON: the Export button, and what a crash or a full storage offers. */
  const exportProject = () => exportDocument(document(), project().name);
  setCrashState({ exportProject, unsaved: saving.unsaved });
  onMount(() => onCleanup(reportUncaughtErrors(notices)));

  // With an account server, its code loads after the editor starts; without one, nothing is fetched.
  const apiBase = apiPath(globalThis.document);
  if (apiBase !== null) {
    import('./platform').then((module) => runWithOwner(owner, () => setPlatform(module.startPlatform({
      base: apiBase,
      store,
      storage,
      project,
      editing: () => saving.unsaved() || canvas.dragging() || vector.busy(),
      flushSave: () => saving.flush(),
      replaceDocument(shown, meta) {
        doc.replace(shown);
        setProject(meta);
        saving.opened(meta);
      },
      openInEditor(meta, opened) {
        openInEditor(meta, opened);
        menu.close();
      },
      refreshProjects: menu.refresh,
      setSyncStatus: saving.setSyncStatus,
      setRemoteConflict: saving.setRemoteConflict,
      notices,
    }))), (error: unknown) => notices.show({ tone: 'error', message: `Syncing with your account is off: its code did not load (${String(error)}). Reload to try again.` }));
  }

  /**
   * Hands the open project, as saved, to the safety net, which keeps it as an earlier version when one is due; `force`,
   * before the document is replaced, keeps it at once as the tab shows it: the save it flushes can be refused (another
   * tab saved newer work, or the storage is full), and what is replaced is this tab's document. Not while the project
   * is being synced: the account keeps its history then.
   */
  function keepVersion(force: boolean) {
    if (synced()) return;
    if (force) saving.flush();
    const id = project().id;
    const json = force ? serializeDocument(document()) : store.json(id);
    if (json !== null) void loadSafety().then((loaded) => loaded?.keep(id, json, force));
  }

  /** Puts an earlier version in place of the open document as one edit, an Undo away. False when it is refused. */
  function restoreVersion(version: SiteDocument): boolean {
    keepVersion(true);
    if (!commit(version)) return false;
    sel.reset(version);
    return true;
  }

  /** Shows `opened` as the open project, starting with a clean slate: no undo history, selection or drag. */
  function openInEditor(meta: ProjectMeta, opened: SiteDocument) {
    keepVersion(true);
    canvas.reset();
    vector.leave();
    setProject(meta);
    doc.reset(opened);
    sel.reset(opened);
    fields.set(null);
    publishing()?.state.openProject(meta.id);
    menu.reset();
    store.setLastOpened(meta.id);
    saving.opened(meta);
    platform()?.opened();
  }

  /**
   * Commits an edit typed into `field`. A rejected edit (or `null`, for input that is not a number
   * where one is needed) leaves the document alone and marks the field with the reason.
   */
  function editField(field: string, next: SiteDocument | null, check?: CommitCheck, rejection = NOT_A_NUMBER_MESSAGE): boolean {
    const issues = next === null ? null : tryCommit(next, { group: field, check });
    if (issues !== null && issues.length === 0) {
      if (fields.current()?.field === field) fields.set(null);
      return true;
    }
    fields.set({ field, message: issues === null ? rejection : `Not saved: ${describeIssues(issues)}` });
    return false;
  }

  const assets = createAssetState({ storage, document, selectedNode: sel.selectedNode, tryCommit, setStatus, account });

  /** What the Posts and Projects panels (and the Style and Theme panels) use to read and change the document. */
  const contentApi: ContentEditorApi = {
    document,
    assets,
    editField,
    commit: (next, check) => commit(next, { check }),
    revertIfInvalid: fields.revertIfInvalid,
    isInvalid: fields.isInvalid,
    FieldError: fields.FieldError,
    removed,
  };

  const inspector: InspectorApi = {
    document,
    fields,
    edits: createInspectorEdits({
      document,
      activePage,
      selectedNode: sel.selectedNode,
      selectedNodeId: sel.selectedNodeId,
      frameWidth: canvas.frameWidth,
      fields,
      commit,
      editField,
    }),
    contentApi,
    assets,
    commit,
    activePage,
    activePageId: sel.activePageId,
    pageCount: () => Object.keys(document().pages).length,
    deleteActivePage: actions.deleteActivePage,
    editingComponent: sel.editingComponent,
    editComponent: sel.editComponent,
    stopEditingComponent: sel.stopEditingComponent,
    deleteEditedComponent: actions.deleteEditedComponent,
    frameWidth: canvas.frameWidth,
    breakpointName: () => canvas.breakpoint().name,
    selectedFrame: canvas.selectedFrame,
    solverStatus: canvas.solverStatus,
    positionFreely: canvas.positionFreely,
    moveSelected: actions.moveSelected,
    duplicateSelected: actions.duplicateSelected,
    makeSelectedComponent: actions.makeSelectedComponent,
    detachSelected: actions.detachSelected,
    deleteSelectedNode: actions.deleteSelectedNode,
    openTheme: () => setRightPanel('theme'),
    openSite: () => setRightPanel('site'),
    vector,
    scene: { tryCommit, setStatus, dialogChanged: setSceneDialogOpen, undo: doc.undo, redo: doc.redo },
  };

  const hasCanvasPage = () => Boolean(sel.editingComponent() || activePage());
  const viewportControls = () => <ViewportControls width={previewWidth()} onChange={setPreviewWidth} />;

  return (
    <main class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-mark">P</span>
          <ProjectSwitcher menu={menu} project={project} />
        </div>
        <div class="status" classList={{ warning: saving.conflict() !== null || saving.storageFull() }}><span class="status-dot" />{status()}</div>
        <div class="top-actions">
          <Show when={platform()}>{(loaded) => <PanelBoundary name="account menu">{untrack(() => loaded().TopBar())}</PanelBoundary>}</Show>
          {/* A project being synced has the account's History instead. */}
          <Show when={!synced()}>
            <button class="button ghost" title="Earlier versions of this project" onClick={() => { void loadSafety(); setHistoryOpen(true); }}>History</button>
          </Show>
          <Show when={historyOpen()}>
            <OnDemandPanel
              component={localHistory}
              props={{
                get safety() { return safety(); },
                get project() { return project(); },
                restore: restoreVersion,
                openCopy: menu.createProject,
                announce: (message: string) => notices.show({ tone: 'info', message }, NOTICE_MS),
                onClose: () => setHistoryOpen(false),
              }}
              what="earlier versions"
            />
          </Show>
          <button class="button ghost" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={doc.history().past.length === 0} onClick={doc.undo}>Undo</button>
          <button class="button ghost" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={doc.history().future.length === 0} onClick={doc.redo}>Redo</button>
          <span class="top-divider" aria-hidden="true" />
          <button class="button ghost" onClick={importing.open}>Import</button>
          <button class="button ghost" onClick={exportProject}>Export</button>
          <button class="button primary" ref={publishButton} onClick={() => void publish()}>Publish</button>
        </div>
      </header>
      {/* Outside the workspace, so it shows whether a page, a post or a project is open. */}
      <Show when={saving.conflict()}>
        {(kind) => (
          <div class="save-conflict" role="alert">
            <span>{CONFLICT_MESSAGES[kind()]}</span>
            <Show when={kind().endsWith('newer')}>
              <button class="button small" onClick={saving.loadNewer}>Load newer version</button>
            </Show>
            <button class="button small" onClick={saving.keepThisVersion}>{kind().endsWith('deleted') ? 'Keep as new project' : 'Keep this tab’s version'}</button>
          </div>
        )}
      </Show>

      <Show when={saving.storageFull()}>
        <div class="save-conflict" role="alert">
          <span>
            The browser’s storage is full, so changes are kept in this tab only. A copy was downloaded. Make room by
            deleting projects you no longer need, then save again.
          </span>
          <button class="button small" onClick={exportProject}>Download a copy (JSON)</button>
          <button class="button small" onClick={() => menu.show()}>Manage projects</button>
          <button class="button small" onClick={saving.retry}>Save again</button>
        </div>
      </Show>

      <Sidebar document={document} selection={sel} actions={actions} contentApi={contentApi} />

      <Show when={sel.contentSelection()}>
        {(selection) => (
          <ContentWorkspace
            api={contentApi}
            selection={selection()}
            previewWidth={previewWidth()}
            toolbar={<><span class="toolbar-title">{selection().id === null ? 'Listing page preview' : 'Writing'}</span>{viewportControls()}</>}
          />
        )}
      </Show>
      {/* The page canvas stays mounted while a post is open, so its size observers keep working. */}
      <section class="workspace" classList={{ hidden: sel.contentSelection() !== null }}>
        <div class="canvas-toolbar">
          <div class="add-menu" title="Adds inside the selected container, or after the selected element">
            <For each={ADDABLE}>
              {(item) => <button onClick={() => actions.addNode(item.type, item.properties)}>+ {item.label}</button>}
            </For>
            {/* A locked block is added with its lock, which its dialog makes first. */}
            <button onClick={() => setAddingLock(actions.newLockedId())}>+ locked content</button>
          </div>
          {viewportControls()}
        </div>
        <VectorToolbar vector={vector} />
        <Show when={sel.editingComponent()}>
          {(id) => (
            <div class="component-banner" role="status">
              <span>Editing component <strong>{componentName(document().nodes[id()])}</strong>. Changes show everywhere it is used ({instancesOf(document(), id()).length}).</span>
              <button class="button small" onClick={sel.stopEditingComponent}>Done</button>
            </div>
          )}
        </Show>
        {/* Focusable, so a page taller than the stage (with the Timeline dock open, say) can be scrolled with the keyboard. */}
        <div class="canvas-stage" tabIndex={0} role="region" aria-label="Canvas">
          <PanelBoundary name="canvas">
            <CanvasView canvas={canvas} vector={vector} previewWidth={previewWidth()} hasPage={hasCanvasPage()} />
          </PanelBoundary>
        </div>
        <Show when={timelineOpen()}>
          <div class="timeline-slot">
            <OnDemandPanel
              component={timelineDock}
              props={{ api: contentApi, get rootId() { return sel.insertionRoot(); }, get selectedId() { return sel.selectedNodeId(); }, select: sel.setSelectedNodeId }}
              what="motion timeline"
            />
          </div>
        </Show>
      </section>

      <aside class="right-panel">
        <div class="panel-heading panel-tabs" role="tablist" aria-label="Right panel">
          <For each={RIGHT_TABS}>
            {(tab) => (
              <button role="tab" id={`tab-${tab}`} aria-selected={rightPanel() === tab} aria-controls={`panel-${tab}`} classList={{ active: rightPanel() === tab }} onClick={() => setRightPanel(tab)}>
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
              </button>
            )}
          </For>
        </div>
        <Show when={rightPanel() === 'theme'}>
          <div id="panel-theme" role="tabpanel" aria-labelledby="tab-theme">
            <OnDemandPanel component={themeEditor} props={{ api: contentApi }} what="theme editor" />
          </div>
        </Show>
        <Show when={rightPanel() === 'site'}>
          <div id="panel-site" role="tabpanel" aria-labelledby="tab-site">
            <OnDemandPanel component={sitePanel} props={{ api: contentApi, editComponent: sel.editComponent }} what="site settings" />
          </div>
        </Show>
        <div id="panel-properties" role="tabpanel" aria-labelledby="tab-properties" hidden={rightPanel() !== 'properties'}>
          <PanelBoundary name="properties panel">
          <Show when={sel.contentSelection()}>
            {(selection) => <ContentProperties api={contentApi} selection={selection()} onDelete={actions.deleteContent} />}
          </Show>
          <Show when={!sel.contentSelection() && sel.selectedNode()} fallback={
            <Show when={!sel.contentSelection()}>
              <Show when={sel.editingComponent()} fallback={<PageProperties api={inspector} />}>
                {(id) => <ComponentProperties api={inspector} id={id()} />}
              </Show>
            </Show>
          }>
            {(node) => <ElementProperties api={inspector} node={node()} />}
          </Show>
          </PanelBoundary>
        </div>
      </aside>

      <ImportDialog state={importing} document={document} />
      <Show when={addingLock()} keyed>
        {(newId) => (
          <OnDemandPanel
            component={lockDialog}
            props={{ document, commit, target: { newId, add: (properties: Record<string, unknown>) => actions.addLocked(newId, properties) }, onClose: () => setAddingLock(null) }}
            what="locked content tools"
          />
        )}
      </Show>
      <ProjectsDialog menu={menu} project={project} persistent={persistent} extras={platform()} />
      <Show when={publishing()}>{(loaded) => createComponent(loaded().Dialog, { publish: loaded().state, document })}</Show>
      <NoticeArea notices={notices} />
    </main>
  );
}
