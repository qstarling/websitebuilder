import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount } from 'solid-js';
import {
  addContentItem,
  addNodeToParent,
  createAndValidateDocument,
  createUniqueId,
  getContentItem,
  getContentItemErrors,
  getContentListingErrors,
  getDocumentErrors,
  getNodeErrors,
  getTokenErrors,
  parseDocument,
  removeContentItem,
  removeNodeWithDescendants,
  serializeDocument,
  type ContentKind,
  type NodeType,
  type Page,
  type SiteDocument,
  type ValidationIssue,
} from '@portfolio-blog/document';
import { loadLayoutSolver, type Frame, type Guide, type PageLayout } from '@portfolio-blog/layout';
import { renderPage } from '@portfolio-blog/renderer';
import { activeBreakpoint, setRect, type Rect } from './layout-editing';
import {
  debounce,
  describeIssues,
  emptyHistory,
  hasContent,
  idInUse,
  layerOrder,
  record,
  redo,
  undo,
  type History,
} from './editor-state';
import {
  ContentList,
  ContentProperties,
  ContentWorkspace,
  type CommitCheck,
  type ContentEditorApi,
  type ContentSelection,
} from './ContentEditor';
import {
  COMPONENT_VIEW_PAGE,
  componentName,
  componentView,
  deleteComponent,
  detachInstance,
  insertInstance,
  instancesOf,
  isComponent,
  listComponents,
  makeComponent,
  nodeBudgetProblem,
  wouldContainItself,
} from './components';
import {
  depthBelow,
  duplicateNode,
  insertChild,
  insertionPoint,
  moveAmongSiblings,
} from './tree-editing';
import {
  INDEX_KEY,
  PROJECT_KEY_PREFIX,
  ProjectStore,
  UNSAVED_PROJECT_ID,
  memoryStorage,
  openInitialProject,
  revisionOf,
  slugify,
  type ProjectMeta,
  type StorageLike,
} from './projects';
import { animationPreviewCss } from './animation-preview';
import { createAssetState } from './asset-state';
import { NOT_A_NUMBER_MESSAGE, createFieldErrors } from './field-errors';
import { ComponentProperties, ElementProperties, PageProperties, type InspectorApi } from './Inspector';
import { createInspectorEdits, layerName, typeIcon } from './inspector-state';
import { PreviewFrame, isElement } from './PreviewFrame';
import { ProjectSwitcher, ProjectsDialog } from './ProjectsMenu';
import { createProjectsMenu } from './projects-menu';
import { PublishDialog } from './PublishDialog';
import { ThemeEditor } from './ThemeEditor';
import { createPublishState, downloadBlob } from './publish-state';
import { makeStarterDocument } from './starter-documents';

/** How long typing must pause before the document is written to localStorage. */
const SAVE_DELAY_MS = 400;
const STORAGE_FULL_MESSAGE = 'Not saved: the browser’s storage is full or unavailable';
const DELETED_ELSEWHERE_MESSAGE = 'Not saved: this project was deleted in another tab';
const NEWER_ELSEWHERE_MESSAGE = 'Not saved: another tab saved newer changes to this project';
/** What the Add buttons create, in toolbar order. Components are added from the Components list. */
const ADDABLE: { type: NodeType; label: string; properties: Record<string, unknown> }[] = [
  { type: 'heading', label: 'heading', properties: { text: 'New heading', level: 2 } },
  { type: 'text', label: 'text', properties: { text: 'Add some text...' } },
  { type: 'section', label: 'section', properties: { label: 'New section' } },
  { type: 'container', label: 'container', properties: { label: 'New container' } },
  { type: 'image', label: 'image', properties: { src: '', alt: '' } },
  { type: 'button', label: 'button', properties: { label: 'Button', href: '' } },
  { type: 'interactive', label: 'link block', properties: { kind: 'link', label: 'Link block', href: '/' } },
];

/**
 * The canvas's own rules inside its frame, under the document's stylesheet: hover outlines,
 * click targets for empty elements, and the layout overlay. The page itself is styled only by the document.
 */
const CANVAS_CSS = `html { touch-action: none; }
[data-node-id] { cursor: default; }
[data-node-id]:hover:not(:has([data-node-id]:hover)) { outline: 1px solid rgba(255,90,54,.45); outline-offset: 1px; }
/* Nodes with nothing to show still need a target to click. :where() keeps these placeholders at zero
   specificity, so a document's own min-height or border always wins over them. */
:where(.pb-node:empty:not(img)) { min-height: 40px; border: 1px dashed rgba(23,23,23,.25); }
:where(.pb-model3d:empty) { min-height: 160px; }
/* An instance is selected and hovered as one piece; what is inside belongs to the component. */
.pb-component [data-node-id]:hover { outline: none !important; }
.pb-component:hover { outline: 1px dashed rgba(124, 77, 196, .7) !important; outline-offset: 1px; }
.pb-component [data-node-id] { cursor: default; }
.layout-overlay { position: absolute; inset: 0; pointer-events: none; }
.snap-guide { position: absolute; background: #ff3b8d; }
.snap-guide.x { width: 1px; transform: translateX(-0.5px); }
.snap-guide.y { height: 1px; transform: translateY(-0.5px); }
.frame-badge { position: absolute; padding: 2px 6px; border-radius: 3px; background: #ff5a36; color: white; font: 700 10px/1.4 system-ui, sans-serif; white-space: nowrap; }
/* The page's animations are held still, so the boxes the canvas measures and drags are where the layout puts them;
   the Animation panel plays one at a time (animation-preview.ts). */
[data-node-id] { animation: none !important; }`;

/**
 * localStorage, or a stand-in that lasts until the tab closes when the browser refuses storage
 * (some private modes, or blocked site data). `persistent` says which one it is.
 */
function openStorage(): { storage: StorageLike; persistent: boolean } {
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

type Sizes = Record<string, { width: number; height: number }>;

function sameSizes(a: Sizes, b: Sizes): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    const x = a[key]!;
    const y = b[key];
    return y !== undefined && Math.abs(x.width - y.width) < 0.01 && Math.abs(x.height - y.height) < 0.01;
  });
}

/** A number for display: whole pixels unless there is a fraction worth showing. */
function px(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/**
 * A drag in progress. Boxes are in the dragged element's parent's coordinates, where its rect
 * lives; `origin` is where that parent's corner is on the canvas, for drawing guides.
 */
interface Drag {
  id: string;
  startX: number;
  startY: number;
  frame: Frame;
  /** What the dragged box snaps to: its parent's box and its siblings, as they were at the start. */
  targets: Rect[];
  origin: { x: number; y: number };
  breakpoint: string;
  moved: boolean;
}

export default function App() {
  const { storage, persistent } = openStorage();
  const store = new ProjectStore(storage);
  const initial = openInitialProject(store, () => ({ name: 'My site', doc: makeStarterDocument() }));
  const [project, setProject] = createSignal<ProjectMeta>(initial.meta);
  const [document, setDocument] = createSignal<SiteDocument>(initial.doc);
  const [activePageId, setActivePageId] = createSignal(Object.keys(document().pages)[0] ?? '');
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  /** The post, project or listing open in the workspace instead of the active page, if any. */
  const [contentSelection, setContentSelection] = createSignal<ContentSelection | null>(null);
  const [status, setStatus] = createSignal('All changes saved');
  /**
   * Set when the open project changed under this tab: another tab deleted it, or saved newer work.
   * Saves are refused until the person picks what to keep, so neither tab's work is lost silently.
   */
  const [saveConflict, setSaveConflict] = createSignal<'deleted' | 'newer' | null>(null);
  /** The open project's revision as this tab last read or wrote it. */
  let savedRevision = revisionOf(initial.meta);
  const [previewWidth, setPreviewWidth] = createSignal<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [importOpen, setImportOpen] = createSignal(false);
  const [importJson, setImportJson] = createSignal('');
  const [importConfirm, setImportConfirm] = createSignal(false);
  const [importError, setImportError] = createSignal<string | null>(null);
  const [history, setHistory] = createSignal<History<SiteDocument>>(emptyHistory());
  /** Which panel the right side shows: the selection's properties, or the theme. */
  const [rightPanel, setRightPanel] = createSignal<'properties' | 'theme'>('properties');
  const fields = createFieldErrors();

  /** The component open for editing; while set, the canvas shows it instead of the active page. */
  const [editingComponent, setEditingComponent] = createSignal<string | null>(null);
  /** The page id the canvas renders: the active page, or the made-up page holding the edited component. */
  const viewRoot = () => (editingComponent() ? COMPONENT_VIEW_PAGE : activePageId());
  const viewOf = (doc: SiteDocument) => {
    const id = editingComponent();
    return id ? componentView(doc, id) : doc;
  };
  const components = createMemo(() => listComponents(document()));

  const activePage = createMemo<Page | undefined>(() => document().pages[activePageId()]);
  const selectedNode = createMemo(() =>
    selectedNodeId() ? document().nodes[selectedNodeId()!] ?? null : null,
  );
  // Selecting an element or opening a post is asking to see its properties.
  createEffect(on([selectedNodeId, contentSelection], ([id, content]) => {
    if (id !== null || content !== null) setRightPanel('properties');
  }, { defer: true }));
  const visibleNodes = createMemo(() => {
    const doc = viewOf(document());
    return layerOrder(doc, viewRoot()).map((node) => ({ node, depth: depthBelow(doc, node.id, viewRoot()) }));
  });
  // An error belongs to the field it was shown beside; moving elsewhere clears it.
  createEffect(on([selectedNodeId, activePageId, editingComponent], () => fields.set(null), { defer: true }));

  const publishing = createPublishState({ storage, document, project, setStatus });
  const assets = createAssetState({ storage, document, selectedNode, tryCommit: (next) => tryCommit(next), setStatus });
  const menu = createProjectsMenu({
    store,
    project,
    setProject,
    flushSave: () => saver.flush(),
    cancelSave: () => saver.cancel(),
    openInEditor,
    forgetProject: publishing.forgetProject,
  });

  // ---------------------------------------------------------------------------
  // Canvas
  // ---------------------------------------------------------------------------

  // While an element is dragged, the canvas shows this unsaved copy; it is committed on release.
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const shown = () => draft() ?? document();
  const shownView = createMemo(() => viewOf(shown()));

  // The canvas shows exactly what the shared renderer produces, in a sandboxed frame as wide as the
  // Desktop, Tablet or Mobile button says, so the page's breakpoints are measured against it.
  const rendered = createMemo(() => renderPage(shownView(), viewRoot()));

  // The layout solver knows where every element is at the frame's width, from the document alone:
  // it drives dragging, snapping and the numbers in the Layout panel. Text sizes it cannot work out
  // are read from the canvas and passed in.
  const [solver] = createResource(() =>
    loadLayoutSolver().catch((error: unknown) => {
      console.error('The layout solver did not load; dragging is off.', error);
      return null;
    }),
  );
  let previewEl: HTMLElement | undefined;
  /** The canvas frame's document, once it has loaded. */
  const [canvasDoc, setCanvasDoc] = createSignal<Document | null>(null);
  const [frameWidth, setFrameWidth] = createSignal(0);
  const [pageWidth, setPageWidth] = createSignal(0);
  const [measured, setMeasured] = createSignal<Sizes>({}, { equals: sameSizes });
  const [guides, setGuides] = createSignal<Guide[]>([]);
  const [selectedBox, setSelectedBox] = createSignal<Rect | null>(null);
  const pageElement = () => canvasDoc()?.querySelector<HTMLElement>('main[data-page-id]') ?? null;
  const nodeElement = (id: string) => pageElement()?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`) ?? null;

  /** An element's border box relative to the page. */
  function boxOf(element: Element): Rect {
    const page = pageElement()!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { x: box.x - page.x, y: box.y - page.y, width: box.width, height: box.height };
  }

  /**
   * Where a node's rect is measured from: the padding-box corner of its parent element, relative to
   * the page. Read from the canvas, because ancestors' own styles (padding, margins) move it in ways
   * the solver does not model; the rect itself is relative to this corner either way.
   */
  function originOf(id: string): { x: number; y: number } {
    const parent = nodeElement(id)?.parentElement?.closest<HTMLElement>('[data-node-id], main[data-page-id]');
    if (!parent) return { x: 0, y: 0 };
    const box = boxOf(parent);
    return { x: box.x + parent.clientLeft, y: box.y + parent.clientTop };
  }

  function readWidths() {
    if (!previewEl) return;
    // The frame has no padding or border, so its client width is the viewport width its media queries see.
    setFrameWidth(previewEl.clientWidth);
    setPageWidth(pageElement()?.getBoundingClientRect().width ?? previewEl.clientWidth);
  }
  onMount(() => {
    readWidths();
    const observer = new ResizeObserver(readWidths);
    if (previewEl) observer.observe(previewEl);
    onCleanup(() => observer.disconnect());
  });

  const layout = createMemo<PageLayout | null>(() => {
    const instance = solver();
    const doc = shownView();
    if (!instance || pageWidth() <= 0 || !doc.pages[viewRoot()]) return null;
    try {
      return instance.solve(doc, viewRoot(), { width: pageWidth(), viewportWidth: frameWidth(), measured: measured() });
    } catch (error) {
      console.error(error);
      return null;
    }
  });
  const breakpoint = createMemo(() => activeBreakpoint(frameWidth()));
  const selectedFrame = createMemo(() => layout()?.frames.find((frame) => frame.id === selectedNodeId()) ?? null);

  // After each render, read the sizes of content-sized elements (text, headings...) from the canvas.
  createEffect(() => {
    rendered();
    canvasDoc();
    const current = layout();
    if (!current) return;
    const ids = current.frames.filter((frame) => frame.contentSized).map((frame) => frame.id);
    const selected = selectedNodeId();
    requestAnimationFrame(() => {
      const main = pageElement();
      if (!main) return;
      // Disclosures stay open on the canvas, so what is inside them can be seen and selected.
      for (const details of main.querySelectorAll('details')) details.open = true;
      readWidths();
      const selectedElement = selected ? nodeElement(selected) : null;
      setSelectedBox(selectedElement ? boxOf(selectedElement) : null);
      const sizes: Sizes = {};
      for (const id of ids) {
        const element = main.querySelector(`[data-node-id="${CSS.escape(id)}"]`);
        if (!element) continue;
        const box = element.getBoundingClientRect();
        sizes[id] = { width: box.width, height: box.height };
      }
      setMeasured(sizes);
    });
  });
  const selectionCss = createMemo(() => {
    const id = selectedNodeId();
    return id ? `[data-node-id="${CSS.escape(id)}"] { outline: 2px solid #ff5a36; outline-offset: 1px; }` : '';
  });

  // One handler on the frame: a press selects the innermost node under it, or clears the selection
  // when it lands on the frame itself (empty space around the page). Pressing on an
  // element placed by its rect also starts dragging it.
  let drag: Drag | null = null;

  /**
   * The element a press on the canvas selects: the innermost node under it, except that inside a
   * component instance it is the outermost instance, since what is inside belongs to the component.
   */
  function canvasTarget(target: Element): string | null {
    let element = target.closest('[data-node-id]');
    let chosen = element;
    while (element) {
      if (element.hasAttribute('data-component')) chosen = element;
      element = element.parentElement?.closest('[data-node-id]') ?? null;
    }
    return chosen?.getAttribute('data-node-id') ?? null;
  }

  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || !isElement(event.target)) return;
    const id = canvasTarget(event.target);
    setSelectedNodeId(id);
    const current = layout();
    const frame = id ? current?.frames.find((f) => f.id === id) : undefined;
    if (!id || !current || !frame || frame.placement !== 'absolute') return;
    event.preventDefault();
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    const parent = nodeElement(id)?.parentElement?.closest<HTMLElement>('[data-node-id], main[data-page-id]');
    const siblings = current.frames
      .filter((f) => f.parentId === frame.parentId && f.id !== id)
      .map((f) => ({ x: f.localX, y: f.localY, width: f.width, height: f.height }));
    const parentBox = { x: 0, y: 0, width: parent?.clientWidth ?? current.width, height: parent?.clientHeight ?? current.height };
    drag = {
      id,
      startX: event.clientX,
      startY: event.clientY,
      frame,
      targets: [parentBox, ...siblings],
      origin: originOf(id),
      breakpoint: breakpoint().name,
      moved: false,
    };
  }

  function pointerMove(event: PointerEvent) {
    const instance = solver();
    if (!drag || !instance) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const { frame, origin } = drag;
    const moved = { x: frame.localX + dx, y: frame.localY + dy, width: frame.width, height: frame.height };
    // Alt turns snapping off, as in most design tools.
    const current = layout();
    if (!current) return;
    const snapped = event.altKey ? { box: moved, guides: [] } : instance.snap(current, drag.id, moved, { targets: drag.targets });
    setGuides(snapped.guides.map((guide) => guide.axis === 'x'
      ? { ...guide, at: guide.at + origin.x, from: guide.from + origin.y, to: guide.to + origin.y }
      : { ...guide, at: guide.at + origin.y, from: guide.from + origin.x, to: guide.to + origin.x }));
    setDraft(setRect(document(), drag.id, drag.breakpoint, { ...snapped.box }));
  }

  function pointerUp() {
    const finished = drag;
    drag = null;
    const next = draft();
    setDraft(null);
    setGuides([]);
    if (finished?.moved && next) commit(next, { check: { node: finished.id } });
  }

  // Links and disclosures on the canvas are for editing: a click selects, it does not follow or fold.
  function canvasClick(event: MouseEvent) {
    if (isElement(event.target) && event.target.closest('a, summary')) event.preventDefault();
  }

  // The canvas frame is a document of its own: presses and keys there are handled here.
  createEffect(() => {
    const doc = canvasDoc();
    if (!doc) return;
    const root = doc.documentElement;
    root.addEventListener('pointerdown', pointerDown);
    root.addEventListener('pointermove', pointerMove);
    root.addEventListener('pointerup', pointerUp);
    root.addEventListener('pointercancel', pointerUp);
    root.addEventListener('click', canvasClick);
    // After a press on the canvas, focus is in the frame; shortcuts still apply.
    doc.addEventListener('keydown', onKey);
    onCleanup(() => {
      root.removeEventListener('pointerdown', pointerDown);
      root.removeEventListener('pointermove', pointerMove);
      root.removeEventListener('pointerup', pointerUp);
      root.removeEventListener('pointercancel', pointerUp);
      root.removeEventListener('click', canvasClick);
      doc.removeEventListener('keydown', onKey);
    });
  });

  /** Pins the selected element where it is now, so it can be dragged. */
  function positionFreely() {
    const id = selectedNodeId();
    const frame = selectedFrame();
    const node = selectedNode();
    const element = id ? nodeElement(id) : null;
    if (!id || !frame || !node || !element) return;
    // Pinned exactly where the canvas shows it now, relative to its parent.
    const box = boxOf(element);
    const origin = originOf(id);
    // With no rects yet, the first one applies at every width; later edits override it per breakpoint.
    const at = (node.layout ?? []).length === 0 ? 'base' : breakpoint().name;
    const inFlow = frame.placement === 'flow';
    commit(setRect(document(), id, at, {
      x: inFlow ? 0 : box.x - origin.x,
      y: inFlow ? 0 : box.y - origin.y,
      width: box.width || 120,
      height: box.height || 40,
    }), { check: { node: id } });
  }

  // ---------------------------------------------------------------------------
  // Saving and projects
  // ---------------------------------------------------------------------------

  /**
   * Writes the open project to storage. Called through `saver`, not on every keystroke. Refuses
   * (and says why) when another tab deleted the project or saved newer work, unless `overwrite`.
   */
  function save(overwrite = false) {
    try {
      const result = store.save(project().id, document(), overwrite ? undefined : savedRevision);
      if (result.status === 'saved') {
        savedRevision = result.revision;
        setSaveConflict(null);
        setStatus(persistent ? 'All changes saved' : 'Saved until this tab closes');
        menu.refresh();
      } else if (project().id === UNSAVED_PROJECT_ID) {
        setStatus(STORAGE_FULL_MESSAGE);
      } else {
        markConflict(result.status === 'deleted' ? 'deleted' : 'newer');
      }
    } catch {
      setStatus(STORAGE_FULL_MESSAGE);
    }
  }
  const saver = debounce(() => save(), SAVE_DELAY_MS);

  function markConflict(kind: 'deleted' | 'newer') {
    setSaveConflict(kind);
    setStatus(kind === 'deleted' ? DELETED_ELSEWHERE_MESSAGE : NEWER_ELSEWHERE_MESSAGE);
  }

  /**
   * After another tab wrote to storage: notices when the open project was deleted there or saved
   * with newer work. Newer work replaces this tab's view when this tab has nothing unsaved;
   * otherwise saving stops and the person chooses which version to keep.
   */
  function checkOpenProject() {
    const id = project().id;
    if (id === UNSAVED_PROJECT_ID) return;
    const meta = store.get(id);
    if (!meta) {
      markConflict('deleted');
      return;
    }
    if (revisionOf(meta) === savedRevision) return;
    if (!saver.pending() && !drag && saveConflict() === null && loadNewerVersion()) return;
    markConflict('newer');
  }

  /**
   * Shows what another tab saved to the open project. The version it replaces stays one Undo away.
   * Returns false when the stored project is missing or does not load.
   */
  function loadNewerVersion(): boolean {
    const meta = store.get(project().id);
    const doc = meta ? store.load(meta.id) : null;
    if (!meta || !doc) return false;
    saver.cancel();
    savedRevision = revisionOf(meta);
    setHistory(record(history(), document()));
    showDocument(doc);
    setSaveConflict(null);
    setStatus(persistent ? 'All changes saved' : 'Saved until this tab closes');
    menu.refresh();
    return true;
  }

  /** "Keep this tab's version" after a conflict: saves it over what the other tab wrote. */
  function keepThisVersion() {
    saver.cancel();
    if (saveConflict() === 'deleted') menu.createProject(project().name, document());
    else save(true);
  }

  createEffect(() => { globalThis.document.title = `${project().name} · Portfolio Builder`; });

  /** Shows `doc` as the open project, starting with a clean slate: no undo history, selection or drag. */
  function openInEditor(meta: ProjectMeta, doc: SiteDocument) {
    drag = null;
    setDraft(null);
    setGuides([]);
    setProject(meta);
    setDocument(doc);
    savedRevision = revisionOf(meta);
    setSaveConflict(null);
    setHistory(emptyHistory<SiteDocument>());
    setActivePageId(Object.keys(doc.pages)[0] ?? '');
    setSelectedNodeId(null);
    setEditingComponent(null);
    setContentSelection(null);
    fields.set(null);
    publishing.openProject(meta.id);
    menu.reset();
    store.setLastOpened(meta.id);
    setStatus(persistent ? 'All changes saved' : 'Saved until this tab closes');
    menu.refresh();
  }

  onMount(() => {
    // Another tab added, renamed, deleted or saved a project. A null key means storage was cleared.
    const onStorage = (event: StorageEvent) => {
      if (event.key === INDEX_KEY || event.key === null) menu.refresh();
      if (event.key === INDEX_KEY || event.key === null || event.key === PROJECT_KEY_PREFIX + project().id) checkOpenProject();
    };
    window.addEventListener('storage', onStorage);
    onCleanup(() => window.removeEventListener('storage', onStorage));
  });

  onMount(() => {
    // Nothing typed is lost when the tab closes or goes to the background before the delay ends.
    const flush = () => saver.flush();
    const flushIfHidden = () => { if (globalThis.document.visibilityState === 'hidden') saver.flush(); };
    window.addEventListener('pagehide', flush);
    globalThis.document.addEventListener('visibilitychange', flushIfHidden);
    onCleanup(() => {
      window.removeEventListener('pagehide', flush);
      globalThis.document.removeEventListener('visibilitychange', flushIfHidden);
      saver.flush();
    });
  });

  // ---------------------------------------------------------------------------
  // Committing edits, undo and keys
  // ---------------------------------------------------------------------------

  /**
   * Validates and applies `next`, records the previous document for undo, and schedules a save.
   * Returns why `next` was rejected (changing nothing), or an empty list when it was applied.
   *
   * `check` says the edit changed only one node, post, project, listing or the theme tokens of the current (already
   * valid) document, so only that part is validated: typing into a field does not re-check the
   * whole document each keystroke. Edits sharing a `group` (keystrokes in one field) are undone as
   * one step.
   */
  function tryCommit(next: SiteDocument, options: { group?: string; check?: CommitCheck } = {}): ValidationIssue[] {
    let valid: SiteDocument | null;
    let issues: ValidationIssue[];
    const check = options.check;
    if (check !== undefined) {
      if ('node' in check) issues = getNodeErrors(next.nodes[check.node], check.node);
      else if ('tokens' in check) issues = getTokenErrors(next.tokens).map((issue) => ({ ...issue, path: `/tokens${issue.path}` }));
      else if ('content' in check) {
        const item = getContentItem(next, check.content.kind, check.content.id);
        issues = item ? getContentItemErrors(item) : [{ path: '', message: 'that item no longer exists' }];
      } else {
        const listing = next.content?.[check.listing === 'posts' ? 'postsListing' : 'projectsListing'];
        issues = listing === undefined ? [] : getContentListingErrors(listing);
      }
      valid = issues.length === 0 ? next : null;
    } else {
      valid = createAndValidateDocument(next);
      issues = valid ? [] : getDocumentErrors(next);
    }
    if (!valid) {
      // A rejection with no reported issue would read as success to callers.
      const reasons = issues.length > 0 ? issues : [{ path: '', message: 'is not a valid document' }];
      setStatus(`Change not saved: ${describeIssues(reasons)}`);
      return reasons;
    }
    setHistory(record(history(), document(), { group: options.group }));
    setDocument(valid);
    setStatus('Saving…');
    saver.schedule();
    return [];
  }

  /** `tryCommit`, for callers that only need to know whether it was applied. */
  function commit(next: SiteDocument, options: { group?: string; check?: CommitCheck } = {}): boolean {
    return tryCommit(next, options).length === 0;
  }

  /** Shows a document from the undo history, keeping the active page and selection where they still exist. */
  function restore(doc: SiteDocument) {
    showDocument(doc);
    setStatus('Saving…');
    saver.schedule();
  }

  /** Shows `doc` in place of the open document, keeping the active page and selection where they still exist. */
  function showDocument(doc: SiteDocument) {
    setDocument(doc);
    if (!doc.pages[activePageId()]) setActivePageId(Object.keys(doc.pages)[0] ?? '');
    const selected = selectedNodeId();
    if (selected && !doc.nodes[selected]) setSelectedNodeId(null);
    const open = contentSelection();
    if (open?.id && !getContentItem(doc, open.kind, open.id)) setContentSelection({ kind: open.kind, id: null });
    const editing = editingComponent();
    if (editing && !isComponent(doc.nodes[editing])) setEditingComponent(null);
    fields.set(null);
  }

  function undoEdit() {
    if (drag) return;
    const step = undo(history(), document());
    if (!step) return;
    setHistory(step.history);
    restore(step.value);
  }

  function redoEdit() {
    if (drag) return;
    const step = redo(history(), document());
    if (!step) return;
    setHistory(step.history);
    restore(step.value);
  }

  /** True while a dialog is open; the canvas shortcuts wait until it closes. */
  const dialogOpen = () => importOpen() || menu.isOpen() || publishing.report() !== null;

  /**
   * Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z (or Ctrl+Y) undo and redo, Ctrl/Cmd+D duplicates, Delete
   * removes the selected element, and Escape closes a dialog or steps out of the selection.
   * Inside a text field the browser's own keys apply.
   */
  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (importOpen()) closeImport();
      else if (menu.isOpen()) menu.close();
      else if (publishing.report()) publishing.close();
      else if (selectedNodeId()) setSelectedNodeId(null);
      else if (editingComponent()) stopEditingComponent();
      else return;
      event.preventDefault();
      return;
    }
    const target = isElement(event.target) ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable]')) return;
    // Shortcuts act on the canvas, not on whatever a dialog is showing.
    if (dialogOpen()) return;
    if ((event.key === 'Delete' || event.key === 'Backspace') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (!selectedNodeId()) return;
      event.preventDefault();
      deleteSelectedNode();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'z') {
      event.preventDefault();
      if (event.shiftKey) redoEdit();
      else undoEdit();
    } else if (key === 'y') {
      event.preventDefault();
      redoEdit();
    } else if (key === 'd' && selectedNodeId()) {
      event.preventDefault();
      duplicateSelected();
    }
  }
  onMount(() => {
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });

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

  // ---------------------------------------------------------------------------
  // Pages and elements
  // ---------------------------------------------------------------------------

  /** Shows a page on the canvas, leaving any component being edited. */
  function showPage(id: string) {
    setEditingComponent(null);
    setActivePageId(id);
    setSelectedNodeId(null);
  }

  function addPage() {
    setEditingComponent(null);
    setContentSelection(null);
    const doc = document();
    const id = createUniqueId('page', (candidate) => idInUse(doc, candidate));
    const page: Page = { id, route: `/${id}`, title: 'Untitled page' };
    if (!commit({ ...doc, pages: { ...doc.pages, [id]: page } })) return;
    setActivePageId(id);
    setSelectedNodeId(null);
  }

  function deleteActivePage() {
    if (Object.keys(document().pages).length === 1) return;
    const id = activePageId();
    // The page's id is the parent id of its top-level nodes, so this removes everything on it.
    const next = removeNodeWithDescendants(document(), id);
    const pages = { ...next.pages };
    delete pages[id];
    if (!commit({ ...next, pages })) return;
    setActivePageId(Object.keys(pages)[0] ?? '');
    setSelectedNodeId(null);
  }

  /** The parent new elements go into when nothing is selected: the page, or the component being edited. */
  const insertionRoot = () => editingComponent() ?? activePageId();

  /** Adds an element inside the selected container, after the selected element, or at the end of the page. */
  function addNode(type: NodeType, properties: Record<string, unknown>) {
    const at = insertionPoint(document(), selectedNodeId(), insertionRoot());
    const { document: added, node } = addNodeToParent(document(), at.parentId, type, structuredClone(properties));
    if (commit(insertChild(added, at.parentId, node, at.index))) setSelectedNodeId(node.id);
  }

  /** The selected element, unless it is the component being edited (which is removed from the Components list instead). */
  const removableSelection = () => {
    const id = selectedNodeId();
    return id && id !== editingComponent() ? id : null;
  };

  function deleteSelectedNode() {
    const id = removableSelection();
    if (!id) return;
    if (commit(removeNodeWithDescendants(document(), id))) setSelectedNodeId(null);
  }

  /**
   * Applies an edit that adds component instances, unless it would make a page render more nodes
   * than the renderer allows (M4): nested instances multiply, and past the budget part of the page
   * would be left out. Returns whether it was applied.
   */
  function commitWithinBudget(next: SiteDocument, refusal: string): boolean {
    const problem = nodeBudgetProblem(document(), next, editingComponent());
    if (problem !== null) {
      setStatus(`${refusal}: ${problem}`);
      return false;
    }
    return commit(next);
  }

  function duplicateSelected() {
    const id = removableSelection();
    const copy = id ? duplicateNode(document(), id) : null;
    if (copy && commitWithinBudget(copy.document, 'Not duplicated')) setSelectedNodeId(copy.id);
  }

  function moveSelected(delta: number) {
    const id = removableSelection();
    const next = id ? moveAmongSiblings(document(), id, delta) : null;
    if (next) commit(next);
  }

  // ---------------------------------------------------------------------------
  // Components
  // ---------------------------------------------------------------------------

  function editComponent(id: string) {
    setContentSelection(null);
    setEditingComponent(id);
    setSelectedNodeId(null);
  }

  function stopEditingComponent() {
    setEditingComponent(null);
    setSelectedNodeId(null);
  }

  /** Turns the selected element into a component, leaving an instance where it was. */
  function makeSelectedComponent() {
    const node = selectedNode();
    if (!node) return;
    const taken = components().map((component) => componentName(component).toLowerCase());
    let name = layerName(document(), node);
    if (name === node.type) name = 'Component';
    for (let n = 2; taken.includes(name.toLowerCase()); n++) name = `${name.replace(/ \d+$/, '')} ${n}`;
    const made = makeComponent(document(), node.id, name);
    if (made && commit(made.document)) setSelectedNodeId(made.instanceId);
  }

  /** Why an instance of `componentId` cannot be inserted where a new element would go, or null. */
  function insertProblem(componentId: string): string | null {
    const at = insertionPoint(document(), selectedNodeId(), insertionRoot());
    return wouldContainItself(document(), componentId, at.parentId) ? 'A component cannot contain itself.' : null;
  }

  function insertComponent(componentId: string) {
    if (insertProblem(componentId)) return;
    const at = insertionPoint(document(), selectedNodeId(), insertionRoot());
    const inserted = insertInstance(document(), componentId, at.parentId, at.index);
    if (commitWithinBudget(inserted.document, 'Not inserted')) setSelectedNodeId(inserted.id);
  }

  function detachSelected() {
    const id = selectedNodeId();
    const detached = id ? detachInstance(document(), id) : null;
    if (detached && commit(detached.document)) setSelectedNodeId(detached.id);
  }

  function deleteEditedComponent() {
    const id = editingComponent();
    if (!id || instancesOf(document(), id).length > 0) return;
    if (commit(deleteComponent(document(), id))) stopEditingComponent();
  }

  // ---------------------------------------------------------------------------
  // Posts and projects
  // ---------------------------------------------------------------------------

  /** What the Posts and Projects panels (and the Style panel) use to read and change the document. */
  const contentApi: ContentEditorApi = {
    document,
    editField,
    commit: (next, check) => commit(next, { check }),
    revertIfInvalid: fields.revertIfInvalid,
    isInvalid: fields.isInvalid,
    FieldError: fields.FieldError,
  };

  function openContent(selection: ContentSelection | null) {
    if (selection) setEditingComponent(null);
    setContentSelection(selection);
    setSelectedNodeId(null);
    fields.set(null);
  }

  function addContent(kind: ContentKind) {
    const { document: next, item } = addContentItem(document(), kind);
    if (commit(next)) openContent({ kind, id: item.id });
  }

  function deleteContent(selection: ContentSelection) {
    if (selection.id === null) return;
    if (commit(removeContentItem(document(), selection.kind, selection.id))) openContent({ kind: selection.kind, id: null });
  }

  function ViewportControls() {
    return (
      <div class="viewport-controls" aria-label="Preview width">
        <button classList={{ active: previewWidth() === 'desktop' }} onClick={() => setPreviewWidth('desktop')}>Desktop</button>
        <button classList={{ active: previewWidth() === 'tablet' }} onClick={() => setPreviewWidth('tablet')}>Tablet</button>
        <button classList={{ active: previewWidth() === 'mobile' }} onClick={() => setPreviewWidth('mobile')}>Mobile</button>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Import and export
  // ---------------------------------------------------------------------------

  function exportDocument() {
    const json = serializeDocument(document());
    if (!json) return;
    downloadBlob(new Blob([json], { type: 'application/json' }), `${slugify(project().name)}.json`);
  }

  /** Why pasted text is not an importable document, in a sentence. */
  function importProblem(json: string): string {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      return 'this is not valid JSON.';
    }
    const issues = getDocumentErrors(raw);
    return issues.length > 0 ? describeIssues(issues) : 'this is not a valid portfolio document.';
  }

  function closeImport() {
    setImportOpen(false);
    setImportConfirm(false);
    setImportError(null);
  }

  /** Imports the pasted document. Replacing one with content takes a second, confirming press. */
  function importDocument() {
    const parsed = parseDocument(importJson());
    if (!parsed) {
      setImportConfirm(false);
      setImportError(`Nothing was imported: ${importProblem(importJson())}`);
      setStatus('Import failed');
      return;
    }
    if (hasContent(document()) && !importConfirm()) {
      setImportError(null);
      setImportConfirm(true);
      return;
    }
    const issues = tryCommit(parsed);
    if (issues.length > 0) {
      setImportConfirm(false);
      setImportError(`Nothing was imported: ${describeIssues(issues)}`);
      return;
    }
    setActivePageId(Object.keys(parsed.pages)[0] ?? '');
    setSelectedNodeId(null);
    setContentSelection(null);
    setImportJson('');
    closeImport();
  }

  /** Imports the pasted document as a project of its own, leaving the open one as it is. */
  function importAsProject() {
    const parsed = parseDocument(importJson());
    if (!parsed) {
      setImportConfirm(false);
      setImportError(`Nothing was imported: ${importProblem(importJson())}`);
      setStatus('Import failed');
      return;
    }
    const home = Object.values(parsed.pages).find((page) => page.route === '/') ?? Object.values(parsed.pages)[0];
    if (!menu.createProject(home?.title ? `${home.title} (imported)` : 'Imported project', parsed)) {
      setImportError(`Nothing was imported: ${menu.error() ?? 'it could not be saved.'}`);
      return;
    }
    setImportJson('');
    closeImport();
  }

  const pageCount = () => Object.keys(document().pages).length;
  const nodeCount = () => Object.keys(document().nodes).length;

  const inspector: InspectorApi = {
    document,
    fields,
    edits: createInspectorEdits({ document, activePage, selectedNode, selectedNodeId, frameWidth, fields, commit, editField }),
    contentApi,
    assets,
    commit,
    activePage,
    activePageId,
    pageCount,
    deleteActivePage,
    editingComponent,
    editComponent,
    stopEditingComponent,
    deleteEditedComponent,
    frameWidth,
    breakpointName: () => breakpoint().name,
    selectedFrame,
    positionFreely,
    moveSelected,
    duplicateSelected,
    makeSelectedComponent,
    detachSelected,
    deleteSelectedNode,
    openTheme: () => setRightPanel('theme'),
  };

  const hasCanvasPage = () => Boolean(editingComponent() || activePage());

  return (
    <main class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-mark">P</span>
          <ProjectSwitcher menu={menu} project={project} />
        </div>
        <div class="status" classList={{ warning: saveConflict() !== null }}><span class="status-dot" />{status()}</div>
        <div class="top-actions">
          <button class="button ghost" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={history().past.length === 0} onClick={undoEdit}>Undo</button>
          <button class="button ghost" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={history().future.length === 0} onClick={redoEdit}>Redo</button>
          <span class="top-divider" aria-hidden="true" />
          <button class="button ghost" onClick={() => setImportOpen(true)}>Import</button>
          <button class="button ghost" onClick={exportDocument}>Export</button>
          <button class="button primary" onClick={publishing.publish}>Publish</button>
        </div>
      </header>
      {/* Outside the workspace, so it shows whether a page, a post or a project is open. */}
      <Show when={saveConflict()}>
        {(kind) => (
          <div class="save-conflict" role="alert">
            <span>
              {kind() === 'deleted'
                ? 'This project was deleted in another tab, so changes here are not being saved.'
                : 'Another tab saved newer changes to this project, so changes here are not being saved.'}
            </span>
            <Show when={kind() === 'newer'}>
              <button class="button small" onClick={() => { if (!loadNewerVersion()) markConflict('deleted'); }}>Load newer version</button>
            </Show>
            <button class="button small" onClick={keepThisVersion}>{kind() === 'deleted' ? 'Keep as new project' : 'Keep this tab’s version'}</button>
          </div>
        )}
      </Show>

      <aside class="left-panel">
        <div class="panel-heading">
          <span>Pages</span>
          <button class="icon-button" aria-label="Add page" onClick={addPage}>+</button>
        </div>
        <nav class="page-list">
          <For each={Object.values(document().pages)}>
            {(page) => (
              <button
                class="page-item"
                classList={{ active: !editingComponent() && !contentSelection() && activePageId() === page.id }}
                onClick={() => { openContent(null); showPage(page.id); }}
              >
                <span>{page.title}</span>
                <small>{page.route}</small>
              </button>
            )}
          </For>
        </nav>
        <Show when={!contentSelection()}>
        <div class="panel-heading layers-heading">
          <span>Components</span>
        </div>
        <div class="component-list">
          <For each={components()} fallback={<p class="empty-copy">Select an element and choose Make component to reuse it.</p>}>
            {(component) => (
              <div class="component-item" classList={{ active: editingComponent() === component.id }}>
                <button class="component-name" title="Edit this component" onClick={() => editComponent(component.id)}>
                  <span class="layer-icon">◇</span><span>{componentName(component)}</span>
                </button>
                <button
                  class="icon-button"
                  aria-label={`Insert ${componentName(component)}`}
                  title={insertProblem(component.id) ?? 'Insert on the canvas'}
                  disabled={insertProblem(component.id) !== null}
                  onClick={() => insertComponent(component.id)}
                >+</button>
              </div>
            )}
          </For>
        </div>
        <div class="panel-heading layers-heading">
          <span>Layers</span>
        </div>
        <div class="layer-list">
          <For each={visibleNodes()}>
            {(entry) => (
              <button
                class="layer-item"
                classList={{ active: selectedNodeId() === entry.node.id }}
                style={{ 'padding-left': `${entry.depth * 14}px` }}
                onClick={() => setSelectedNodeId(entry.node.id)}
              >
                <span class="layer-icon">{typeIcon(entry.node)}</span>
                <span>{layerName(document(), entry.node)}</span>
              </button>
            )}
          </For>
          <Show when={visibleNodes().length === 0}>
            <p class="empty-copy">No elements on this page.</p>
          </Show>
        </div>
        </Show>
        <For each={['posts', 'projects'] as const}>
          {(kind) => (
            <ContentList kind={kind} api={contentApi} selection={contentSelection()} onSelect={openContent} onAdd={addContent} />
          )}
        </For>
      </aside>

      <Show when={contentSelection()}>
        {(selection) => (
          <ContentWorkspace
            api={contentApi}
            selection={selection()}
            previewWidth={previewWidth()}
            toolbar={<><span class="toolbar-title">{selection().id === null ? 'Listing page preview' : 'Writing'}</span><ViewportControls /></>}
          />
        )}
      </Show>
      {/* The page canvas stays mounted while a post is open, so its size observers keep working. */}
      <section class="workspace" classList={{ hidden: contentSelection() !== null }}>
        <div class="canvas-toolbar">
          <div class="add-menu" title="Adds inside the selected container, or after the selected element">
            <For each={ADDABLE}>
              {(item) => <button onClick={() => addNode(item.type, item.properties)}>+ {item.label}</button>}
            </For>
          </div>
          <ViewportControls />
        </div>
        <Show when={editingComponent()}>
          {(id) => (
            <div class="component-banner" role="status">
              <span>Editing component <strong>{componentName(document().nodes[id()])}</strong>. Changes show everywhere it is used ({instancesOf(document(), id()).length}).</span>
              <button class="button small" onClick={stopEditingComponent}>Done</button>
            </div>
          )}
        </Show>
        <div class="canvas-stage">
          <article
            class="page-preview"
            classList={{ tablet: previewWidth() === 'tablet', mobile: previewWidth() === 'mobile' }}
            ref={(el) => { previewEl = el; }}
          >
            <PreviewFrame
              title="Page canvas"
              html={rendered().html}
              css={rendered().css}
              frameCss={CANVAS_CSS}
              extraCss={selectionCss() + animationPreviewCss()}
              hidden={!hasCanvasPage()}
              onDocument={(doc) => setCanvasDoc(doc)}
            >
              <div class="layout-overlay" aria-hidden="true">
                <For each={guides()}>
                  {(guide) => (
                    <div
                      class={`snap-guide ${guide.axis}`}
                      style={guide.axis === 'x'
                        ? { left: `${guide.at}px`, top: `${guide.from}px`, height: `${guide.to - guide.from}px` }
                        : { top: `${guide.at}px`, left: `${guide.from}px`, width: `${guide.to - guide.from}px` }}
                    />
                  )}
                </For>
                <Show when={selectedBox()}>
                  {(box) => (
                    <div class="frame-badge" style={{ left: `${box().x}px`, top: `${box().y + box().height + 6}px` }}>
                      {px(box().width)} × {px(box().height)}
                    </div>
                  )}
                </Show>
              </div>
            </PreviewFrame>
            <Show when={!hasCanvasPage()}>
              <div class="empty-copy">Create a page to begin.</div>
            </Show>
          </article>
        </div>
      </section>

      <aside class="right-panel">
        <div class="panel-heading panel-tabs" role="tablist" aria-label="Right panel">
          <button role="tab" id="tab-properties" aria-selected={rightPanel() === 'properties'} aria-controls="panel-properties" classList={{ active: rightPanel() === 'properties' }} onClick={() => setRightPanel('properties')}>Properties</button>
          <button role="tab" id="tab-theme" aria-selected={rightPanel() === 'theme'} aria-controls="panel-theme" classList={{ active: rightPanel() === 'theme' }} onClick={() => setRightPanel('theme')}>Theme</button>
        </div>
        <Show when={rightPanel() === 'theme'}>
          <div id="panel-theme" role="tabpanel" aria-labelledby="tab-theme">
            <ThemeEditor api={contentApi} />
          </div>
        </Show>
        <div id="panel-properties" role="tabpanel" aria-labelledby="tab-properties" hidden={rightPanel() !== 'properties'}>
        <Show when={contentSelection()}>
          {(selection) => <ContentProperties api={contentApi} selection={selection()} onDelete={deleteContent} />}
        </Show>
        <Show when={!contentSelection() && selectedNode()} fallback={
          <Show when={!contentSelection()}>
            <Show when={editingComponent()} fallback={<PageProperties api={inspector} />}>
              {(id) => <ComponentProperties api={inspector} id={id()} />}
            </Show>
          </Show>
        }>
          {(node) => <ElementProperties api={inspector} node={node()} />}
        </Show>
        </div>
      </aside>

      <Show when={importOpen()}>
        <div class="modal-backdrop" onMouseDown={closeImport}>
          <div class="modal" role="dialog" aria-label="Import document" onMouseDown={(event) => event.stopPropagation()}>
            <div class="modal-heading"><h2>Import document</h2><button class="icon-button" aria-label="Close" onClick={closeImport}>×</button></div>
            <textarea
              value={importJson()}
              onInput={(event) => { setImportJson(event.currentTarget.value); setImportConfirm(false); setImportError(null); }}
              placeholder="Paste a validated portfolio document JSON..."
            />
            <Show when={importError()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
            <Show when={importConfirm()}>
              <p class="import-warning" role="alert">
                This replaces the current document ({pageCount()} {pageCount() === 1 ? 'page' : 'pages'}, {nodeCount()} {nodeCount() === 1 ? 'element' : 'elements'}). You can get it back with Undo.
              </p>
            </Show>
            <div class="modal-actions">
              <button class="button ghost" onClick={closeImport}>Cancel</button>
              <button class="button ghost" onClick={importAsProject}>Import as new project</button>
              <button class="button primary" classList={{ confirm: importConfirm() }} onClick={importDocument}>
                {importConfirm() ? 'Replace document' : 'Import'}
              </button>
            </div>
          </div>
        </div>
      </Show>
      <ProjectsDialog menu={menu} project={project} persistent={persistent} />
      <PublishDialog publish={publishing} document={document} />
    </main>
  );
}
