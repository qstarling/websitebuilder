import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount } from 'solid-js';
import {
  addNodeToParent,
  createEmptyDocument,
  createAndValidateDocument,
  createUniqueId,
  getDocumentErrors,
  getNodeErrors,
  parseDocument,
  removeNodeWithDescendants,
  serializeDocument,
  type Node,
  type Page,
  type NodeType,
  type SiteDocument,
  type ValidationIssue,
} from '@portfolio-blog/document';
import { createZip, publishSite, type PublishResult } from '@portfolio-blog/publisher';
import { loadLayoutSolver, type Frame, type Guide, type PageLayout } from '@portfolio-blog/layout';
import { renderPage } from '@portfolio-blog/renderer';
import {
  LEAF_TYPES,
  activeBreakpoint,
  clearRects,
  flowAt,
  patchFlow,
  patchRect,
  rectAt,
  setFlowEnabled,
  setRect,
  type FlowRule,
  type Rect,
} from './layout-editing';
import {
  debounce,
  describeIssues,
  editablePropertyKeys,
  emptyHistory,
  hasContent,
  idInUse,
  layerOrder,
  parsePropertyInput,
  record,
  redo,
  undo,
  type History,
} from './editor-state';
import {
  INDEX_KEY,
  ProjectStore,
  describeAge,
  memoryStorage,
  openInitialProject,
  slugify,
  type ProjectMeta,
  type StorageLike,
} from './projects';

/** How long typing must pause before the document is written to localStorage. */
const SAVE_DELAY_MS = 400;
/** Shown beside a number field holding text that is not a number. */
const NOT_A_NUMBER_MESSAGE = 'Not saved: enter a number.';
const REVERTED_MESSAGE = 'That value was not valid, so the field is back to its last saved value.';
const nodeTypes: NodeType[] = ['heading', 'text', 'section', 'container', 'component', 'image', 'interactive'];

/** A document with the editor's palette and one empty Home page. */
function makeBlankDocument(): SiteDocument {
  const document = createEmptyDocument();
  document.tokens.colors = {
    ...document.tokens.colors,
    primary: '#ff5a36',
    background: '#f4f1ea',
    surface: '#fffdf8',
    textPrimary: '#171717',
  };
  document.pages.home = {
    id: 'home',
    route: '/',
    title: 'Home',
  };
  return document;
}

/** The sample portfolio a first visit opens with. */
function makeStarterDocument(): SiteDocument {
  const document = makeBlankDocument();
  // The look lives in each node's `style` (token names like "serif" or "xxl", or literals), so the
  // canvas and a published page are rendered from the same data by the same renderer.
  const nodes: Node[] = [
    { id: 'hero', type: 'section', parentId: 'home', order: 0, properties: { label: 'Hero' },
      style: { padding: '0 xxl xxl' } },
    { id: 'eyebrow', type: 'text', parentId: 'hero', order: 0,
      properties: { text: 'Independent designer & developer' },
      style: { marginTop: 76, color: '#77766f', fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'name', type: 'heading', parentId: 'hero', order: 1, properties: { text: 'Avery Stone', level: 1 },
      style: { marginTop: 14, maxWidth: 650, fontFamily: 'serif', fontSize: 72, lineHeight: 0.93, letterSpacing: '-.055em', fontWeight: 500 } },
    { id: 'intro', type: 'text', parentId: 'hero', order: 2,
      properties: { text: 'I design expressive digital products with sharp visual systems and thoughtful motion.' },
      style: { marginTop: 30, maxWidth: 470, color: '#57574f', fontSize: 'lg', lineHeight: 1.55 } },
    { id: 'project', type: 'container', parentId: 'hero', order: 3, properties: { label: 'Selected work' },
      style: { marginTop: 58 } },
    { id: 'project-label', type: 'text', parentId: 'project', order: 0, properties: { text: 'Selected work' },
      style: { marginBottom: 13, fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'project-card', type: 'container', parentId: 'project', order: 1, properties: { label: 'Project card' },
      style: { height: 250, display: 'grid', alignContent: 'end', gap: 8, padding: 24, background: '#1d1d1b', color: '#fff' } },
    { id: 'project-index', type: 'text', parentId: 'project-card', order: 0, properties: { text: '01' },
      style: { color: '#aaa99f', fontSize: 11 } },
    { id: 'project-title', type: 'heading', parentId: 'project-card', order: 1,
      properties: { text: 'Brand System', level: 3 },
      style: { fontFamily: 'serif', fontSize: 34, fontWeight: 400 } },
  ];
  for (const node of nodes) document.nodes[node.id] = node;
  return document;
}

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
  const [projects, setProjects] = createSignal<ProjectMeta[]>(store.list());
  const [projectsOpen, setProjectsOpen] = createSignal(false);
  const [projectsError, setProjectsError] = createSignal<string | null>(null);
  /** The project whose name is being edited in the Projects dialog, and the one waiting for a second Delete press. */
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);
  const [document, setDocument] = createSignal<SiteDocument>(initial.doc);
  const [activePageId, setActivePageId] = createSignal(Object.keys(document().pages)[0] ?? '');
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal('All changes saved');
  const [previewWidth, setPreviewWidth] = createSignal<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [importOpen, setImportOpen] = createSignal(false);
  const [importJson, setImportJson] = createSignal('');
  const [importConfirm, setImportConfirm] = createSignal(false);
  const [importError, setImportError] = createSignal<string | null>(null);
  const [publishReport, setPublishReport] = createSignal<PublishResult | null>(null);
  const [history, setHistory] = createSignal<History<SiteDocument>>(emptyHistory());
  /** The field whose last edit was rejected, and what to tell the user about it. */
  const [fieldError, setFieldError] = createSignal<{ field: string; message: string } | null>(null);

  const activePage = createMemo(() => document().pages[activePageId()]);
  const selectedNode = createMemo(() =>
    selectedNodeId() ? document().nodes[selectedNodeId()!] ?? null : null,
  );
  const visibleNodes = createMemo(() => layerOrder(document(), activePageId()));
  // An error belongs to the field it was shown beside; moving elsewhere clears it.
  createEffect(on([selectedNodeId, activePageId], () => setFieldError(null), { defer: true }));

  // While an element is dragged, the canvas shows this unsaved copy; it is committed on release.
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const shown = () => draft() ?? document();

  // The canvas shows exactly what the shared renderer produces. Breakpoints are measured against the
  // preview frame (a container), not the browser window, so the Tablet and Mobile buttons really
  // exercise the responsive layout.
  const rendered = createMemo(() =>
    renderPage(shown(), activePageId(), { responsive: 'container', rootSelector: '.page-preview' }),
  );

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
  let contentEl: HTMLDivElement | undefined;
  const [frameWidth, setFrameWidth] = createSignal(0);
  const [pageWidth, setPageWidth] = createSignal(0);
  const [measured, setMeasured] = createSignal<Sizes>({}, { equals: sameSizes });
  const [guides, setGuides] = createSignal<Guide[]>([]);
  const [selectedBox, setSelectedBox] = createSignal<Rect | null>(null);
  const pageElement = () => contentEl?.querySelector<HTMLElement>('main[data-page-id]') ?? null;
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
    // The frame has no padding or border, so its client width is the width its container queries see.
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
    if (!instance || pageWidth() <= 0 || !activePage()) return null;
    try {
      return instance.solve(shown(), activePageId(), { width: pageWidth(), viewportWidth: frameWidth(), measured: measured() });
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
    const current = layout();
    if (!current) return;
    const ids = current.frames.filter((frame) => frame.contentSized).map((frame) => frame.id);
    const selected = selectedNodeId();
    requestAnimationFrame(() => {
      const main = pageElement();
      if (!main) return;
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
    return id
      ? `.page-preview [data-node-id="${CSS.escape(id)}"] { outline: 2px solid #ff5a36; outline-offset: 1px; }`
      : '';
  });

  // One handler on the frame: a press selects the innermost node under it, or clears the selection
  // when it lands on the frame itself (empty space around the page). Pressing on an
  // element placed by its rect also starts dragging it.
  let drag: Drag | null = null;

  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const id = event.target.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null;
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
    if (finished?.moved && next) commit(next, { node: finished.id });
  }

  function rectEdit(patch: Partial<Rect>): SiteDocument | null {
    const id = selectedNodeId();
    return id ? patchRect(document(), id, frameWidth(), patch) : null;
  }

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
    }), { node: id });
  }

  function flowEdit(patch: Partial<Omit<FlowRule, 'breakpoint'>>): SiteDocument | null {
    const id = selectedNodeId();
    return id ? patchFlow(document(), id, frameWidth(), patch) : null;
  }

  function editFlow(patch: Partial<Omit<FlowRule, 'breakpoint'>>) {
    const next = flowEdit(patch);
    const id = selectedNodeId();
    if (next && id) commit(next, { node: id });
  }

  /** A number from an input, or undefined while it is not one yet. */
  function numberFrom(input: string, min = -Infinity): number | undefined {
    const value = Number(input);
    return input.trim() === '' || !Number.isFinite(value) || value < min ? undefined : value;
  }

  /** Writes the open project to storage. Called through `saver`, not on every keystroke. */
  function save() {
    try {
      store.save(project().id, document());
      setStatus(persistent ? 'All changes saved' : 'Saved until this tab closes');
      refreshProjects();
    } catch {
      setStatus('Not saved: the browser’s storage is full or unavailable');
    }
  }
  const saver = debounce(save, SAVE_DELAY_MS);

  function refreshProjects() {
    setProjects(store.list());
    const current = store.get(project().id);
    if (current && current.name !== project().name) setProject(current);
  }

  createEffect(() => { globalThis.document.title = `${project().name} · Portfolio Builder`; });

  /** Shows `doc` as the open project, starting with a clean slate: no undo history, selection or drag. */
  function openInEditor(meta: ProjectMeta, doc: SiteDocument) {
    drag = null;
    setDraft(null);
    setGuides([]);
    setProject(meta);
    setDocument(doc);
    setHistory(emptyHistory<SiteDocument>());
    setActivePageId(Object.keys(doc.pages)[0] ?? '');
    setSelectedNodeId(null);
    setFieldError(null);
    setPublishReport(null);
    setRenaming(null);
    setConfirmDelete(null);
    setProjectsError(null);
    store.setLastOpened(meta.id);
    setStatus(persistent ? 'All changes saved' : 'Saved until this tab closes');
    refreshProjects();
  }

  function openProject(id: string) {
    if (id === project().id) {
      setProjectsOpen(false);
      return;
    }
    saver.flush();
    const meta = store.get(id);
    const doc = meta ? store.load(id) : null;
    if (!meta || !doc) {
      setProjectsError('That project could not be opened: its saved data is missing or damaged.');
      refreshProjects();
      return;
    }
    openInEditor(meta, doc);
    setProjectsOpen(false);
  }

  /** Creates a project, saves it, and opens it. Returns false (and says why) when it cannot be saved. */
  function createProject(name: string, doc: SiteDocument): boolean {
    saver.flush();
    try {
      openInEditor(store.create(name, doc), doc);
      return true;
    } catch {
      setProjectsError('The new project could not be saved: the browser’s storage is full or unavailable.');
      return false;
    }
  }

  function newProject(kind: 'blank' | 'sample') {
    if (createProject(kind === 'blank' ? 'Untitled project' : 'Sample portfolio', kind === 'blank' ? makeBlankDocument() : makeStarterDocument())) {
      setProjectsOpen(false);
    }
  }

  function renameProject(id: string, name: string) {
    setRenaming(null);
    try {
      store.rename(id, name);
    } catch {
      setProjectsError('The name could not be saved: the browser’s storage is full or unavailable.');
    }
    refreshProjects();
  }

  function duplicateProject(id: string) {
    // The copy should include edits still waiting to be saved.
    if (id === project().id) saver.flush();
    try {
      if (!store.duplicate(id)) setProjectsError('That project could not be copied: its saved data is missing or damaged.');
    } catch {
      setProjectsError('The copy could not be saved: the browser’s storage is full or unavailable.');
    }
    refreshProjects();
  }

  /** Deletes a project after a second, confirming press. Deleting the open one opens the next. */
  function deleteProject(id: string) {
    if (confirmDelete() !== id) {
      setConfirmDelete(id);
      return;
    }
    setConfirmDelete(null);
    const wasOpen = id === project().id;
    if (wasOpen) saver.cancel();
    store.remove(id);
    refreshProjects();
    if (!wasOpen) return;
    for (const meta of store.list()) {
      const doc = store.load(meta.id);
      if (doc) {
        openInEditor(meta, doc);
        return;
      }
    }
    createProject('Untitled project', makeBlankDocument());
  }

  onMount(() => {
    // Another tab added, renamed or deleted a project.
    const onStorage = (event: StorageEvent) => { if (event.key === INDEX_KEY) refreshProjects(); };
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

  /**
   * Validates and applies `next`, records the previous document for undo, and schedules a save.
   * Returns why `next` was rejected (changing nothing), or an empty list when it was applied.
   *
   * `node` says the edit changed only that node of the current (already valid) document, so only
   * that node is validated: typing into a field does not re-check the whole document each
   * keystroke. Edits sharing a `group` (keystrokes in one field) are undone as one step.
   */
  function tryCommit(next: SiteDocument, options: { group?: string; node?: string } = {}): ValidationIssue[] {
    let valid: SiteDocument | null;
    let issues: ValidationIssue[];
    if (options.node !== undefined) {
      issues = getNodeErrors(next.nodes[options.node], options.node);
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
  function commit(next: SiteDocument, options: { group?: string; node?: string } = {}): boolean {
    return tryCommit(next, options).length === 0;
  }

  /** Shows a document from the undo history, keeping the active page and selection where they still exist. */
  function restore(doc: SiteDocument) {
    setDocument(doc);
    if (!doc.pages[activePageId()]) setActivePageId(Object.keys(doc.pages)[0] ?? '');
    const selected = selectedNodeId();
    if (selected && !doc.nodes[selected]) setSelectedNodeId(null);
    setFieldError(null);
    setStatus('Saving…');
    saver.schedule();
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

  onMount(() => {
    // Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z (or Ctrl+Y). Inside a text field the browser's own undo applies.
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable]')) return;
      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redoEdit();
        else undoEdit();
      } else if (key === 'y') {
        event.preventDefault();
        redoEdit();
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });

  /**
   * Commits an edit typed into `field`. A rejected edit (or `null`, for input that is not a number
   * where one is needed) leaves the document alone and marks the field with the reason.
   */
  function editField(field: string, next: SiteDocument | null, node?: string): boolean {
    const issues = next === null ? null : tryCommit(next, { group: field, node });
    if (issues !== null && issues.length === 0) {
      if (fieldError()?.field === field) setFieldError(null);
      return true;
    }
    setFieldError({ field, message: issues === null ? NOT_A_NUMBER_MESSAGE : `Not saved: ${describeIssues(issues)}` });
    return false;
  }

  /** When a field is left holding a rejected value, puts back what is saved and says so. */
  function revertIfInvalid(field: string, input: HTMLInputElement, saved: string) {
    if (fieldError()?.field !== field) return;
    input.value = saved;
    setFieldError({ field, message: REVERTED_MESSAGE });
  }

  /** onChange for a selected node's number field: commits a valid number, otherwise puts the saved one back. */
  function numberChange(field: string, saved: () => number, min: number, apply: (value: number) => SiteDocument | null) {
    return (event: Event & { currentTarget: HTMLInputElement }) => {
      const input = event.currentTarget;
      const value = numberFrom(input.value, min);
      const node = selectedNodeId() ?? undefined;
      if (value !== undefined && editField(field, apply(value), node)) return;
      input.value = String(saved());
      setFieldError({ field, message: REVERTED_MESSAGE });
    };
  }

  function FieldError(props: { field: string; prefix?: boolean }) {
    const error = () => {
      const current = fieldError();
      if (!current) return null;
      return (props.prefix ? current.field.startsWith(props.field) : current.field === props.field) ? current.message : null;
    };
    return <Show when={error()}>{(message) => <small class="field-error" role="alert">{message()}</small>}</Show>;
  }

  function updatePage(field: 'title' | 'route', value: string) {
    const page = activePage();
    if (!page) return;
    editField(`page:${page.id}:${field}`, {
      ...document(),
      pages: { ...document().pages, [page.id]: { ...page, [field]: value } },
    });
  }

  function addPage() {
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

  function addNode(type: NodeType) {
    const properties = type === 'heading'
      ? { text: 'New heading' }
      : type === 'text'
        ? { text: 'Add some text...' }
        : { label: `New ${type}` };
    // The helper orders the node among its siblings under the active page.
    const { document: next, node } = addNodeToParent(document(), activePageId(), type, properties);
    if (commit(next)) setSelectedNodeId(node.id);
  }

  function deleteSelectedNode() {
    const id = selectedNodeId();
    if (!id) return;
    if (commit(removeNodeWithDescendants(document(), id))) setSelectedNodeId(null);
  }

  function propertyField(nodeId: string, key: string): string {
    return `prop:${nodeId}:${key}`;
  }

  function updateNodeProperty(key: string, input: string) {
    const node = selectedNode();
    if (!node) return;
    // Every input here produces a string, but the renderer reads some properties as numbers (a
    // heading's `level`): a numeric property stays numeric, and text that is not a number is rejected.
    const parsed = parsePropertyInput(node.properties?.[key], input);
    editField(propertyField(node.id, key), parsed.ok
      ? {
        ...document(),
        nodes: {
          ...document().nodes,
          [node.id]: { ...node, properties: { ...node.properties, [key]: parsed.value } },
        },
      }
      : null, node.id);
  }

  function updatePrimaryColor(value: string) {
    editField('theme:primary', {
      ...document(),
      tokens: {
        ...document().tokens,
        colors: { ...document().tokens.colors, primary: value },
      },
    });
  }

  /** Hands `blob` to the browser as a download. `document` is the SiteDocument signal here, so reach the DOM via globalThis. */
  function download(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const anchor = globalThis.document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    // Revoking right after click() can cancel the download in some browsers; give it time to start.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function exportDocument() {
    const json = serializeDocument(document());
    if (!json) return;
    download(new Blob([json], { type: 'application/json' }), `${slugify(project().name)}.json`);
  }

  function publish() {
    const result = publishSite(document());
    setPublishReport(result);
    setStatus(result.ok ? `Published ${result.pages.length} page(s)` : 'Publish failed');
  }

  function downloadSite() {
    const result = publishReport();
    if (!result?.ok) return;
    download(new Blob([new Uint8Array(createZip(result.files, { folder: 'site' }))], { type: 'application/zip' }), `${slugify(project().name)}-site.zip`);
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
    if (!createProject(home?.title ? `${home.title} (imported)` : 'Imported project', parsed)) {
      setImportError(`Nothing was imported: ${projectsError() ?? 'it could not be saved.'}`);
      return;
    }
    setImportJson('');
    closeImport();
  }

  const pageCount = () => Object.keys(document().pages).length;
  const nodeCount = () => Object.keys(document().nodes).length;

  return (
    <main class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-mark">P</span>
          <button
            class="project-switcher"
            aria-label={`Projects (open: ${project().name})`}
            title="Open, create, rename or delete projects"
            onClick={() => { refreshProjects(); setProjectsError(null); setProjectsOpen(true); }}
          >
            <span class="project-name">{project().name}</span><span aria-hidden="true">▾</span>
          </button>
        </div>
        <div class="status"><span class="status-dot" />{status()}</div>
        <div class="top-actions">
          <button class="button ghost" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={history().past.length === 0} onClick={undoEdit}>Undo</button>
          <button class="button ghost" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={history().future.length === 0} onClick={redoEdit}>Redo</button>
          <span class="top-divider" aria-hidden="true" />
          <button class="button ghost" onClick={() => setImportOpen(true)}>Import</button>
          <button class="button ghost" onClick={exportDocument}>Export</button>
          <button class="button primary" onClick={publish}>Publish</button>
        </div>
      </header>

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
                classList={{ active: activePageId() === page.id }}
                onClick={() => { setActivePageId(page.id); setSelectedNodeId(null); }}
              >
                <span>{page.title}</span>
                <small>{page.route}</small>
              </button>
            )}
          </For>
        </nav>
        <div class="panel-heading layers-heading">
          <span>Layers</span>
        </div>
        <div class="layer-list">
          <For each={visibleNodes()}>
            {(node) => (
              <button
                class="layer-item"
                classList={{ active: selectedNodeId() === node.id }}
                onClick={() => setSelectedNodeId(node.id)}
              >
                <span class="layer-icon">{node.type === 'heading' ? 'H' : node.type === 'text' ? 'T' : '□'}</span>
                <span>{String(node.properties?.label ?? node.properties?.text ?? node.type)}</span>
              </button>
            )}
          </For>
          <Show when={visibleNodes().length === 0}>
            <p class="empty-copy">No elements on this page.</p>
          </Show>
        </div>
      </aside>

      <section class="workspace">
        <div class="canvas-toolbar">
          <div class="add-menu">
            <For each={nodeTypes.slice(0, 4)}>
              {(type) => <button onClick={() => addNode(type)}>+ {type}</button>}
            </For>
          </div>
          <div class="viewport-controls" aria-label="Preview width">
            <button classList={{ active: previewWidth() === 'desktop' }} onClick={() => setPreviewWidth('desktop')}>Desktop</button>
            <button classList={{ active: previewWidth() === 'tablet' }} onClick={() => setPreviewWidth('tablet')}>Tablet</button>
            <button classList={{ active: previewWidth() === 'mobile' }} onClick={() => setPreviewWidth('mobile')}>Mobile</button>
          </div>
        </div>
        <div class="canvas-stage">
          <article
            class="page-preview"
            classList={{ tablet: previewWidth() === 'tablet', mobile: previewWidth() === 'mobile' }}
            ref={(el) => { previewEl = el; }}
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={pointerUp}
          >
            <style>{rendered().css}</style>
            <style>{selectionCss()}</style>
            <Show when={activePage()} fallback={<div class="empty-copy">Create a page to begin.</div>}>
              {/* The renderer escapes everything it takes from the document, so its HTML is safe to insert. */}
              <div class="page-content" ref={(el) => { contentEl = el; }}>
                <div class="page-html" innerHTML={rendered().html} />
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
              </div>
            </Show>
          </article>
        </div>
      </section>

      <aside class="right-panel">
        <div class="panel-heading"><span>Properties</span></div>
        <Show when={selectedNode()} fallback={
          <>
            <div class="property-section">
              <label>Page title
                <input
                  value={activePage()?.title ?? ''}
                  aria-invalid={fieldError()?.field === `page:${activePageId()}:title`}
                  onInput={(event) => updatePage('title', event.currentTarget.value)}
                  onChange={(event) => revertIfInvalid(`page:${activePageId()}:title`, event.currentTarget, activePage()?.title ?? '')}
                />
                <FieldError field={`page:${activePageId()}:title`} />
              </label>
              <label>Route
                <input
                  value={activePage()?.route ?? ''}
                  aria-invalid={fieldError()?.field === `page:${activePageId()}:route`}
                  onInput={(event) => updatePage('route', event.currentTarget.value)}
                  onChange={(event) => revertIfInvalid(`page:${activePageId()}:route`, event.currentTarget, activePage()?.route ?? '')}
                />
                <FieldError field={`page:${activePageId()}:route`} />
              </label>
            </div>
            <div class="property-section">
              <h3>Theme</h3>
              <label>Primary color
                <span class="color-input"><input type="color" value={document().tokens.colors.primary} onInput={(event) => updatePrimaryColor(event.currentTarget.value)} /><code>{document().tokens.colors.primary}</code></span>
                <FieldError field="theme:primary" />
              </label>
            </div>
            <button class="button danger" onClick={deleteActivePage}>Delete page</button>
          </>
        }>
          {(node) => (
            <>
              <div class="selected-summary">
                <span class="selected-icon">{node().type === 'heading' ? 'H' : node().type === 'text' ? 'T' : '□'}</span>
                <div><strong>{node().type}</strong><small>{node().id}</small></div>
              </div>
              <div class="property-section layout-section">
                <h3>Layout <small>Editing {breakpoint().name} · {frameWidth()}px</small></h3>
                <Show when={selectedFrame()} fallback={<p class="layout-note">Not laid out on this page.</p>}>
                  {(frame) => {
                    const rect = () => rectAt(node(), frameWidth());
                    const flow = () => flowAt(node(), frameWidth());
                    const isLeaf = () => LEAF_TYPES.has(node().type);
                    return (
                      <>
                        <p class="layout-note">
                          {frame().placement === 'absolute'
                            ? 'Positioned in its parent. Drag it on the canvas; hold Alt to turn off snapping.'
                            : frame().placement === 'flow'
                              ? 'Placed by its parent’s flow layout.'
                              : 'In normal flow: placed by its style and content.'}
                        </p>
                        <Show when={rect()} fallback={
                          <button class="button small" onClick={positionFreely}>
                            {frame().placement === 'flow' ? 'Set a fixed size' : 'Position freely'}
                          </button>
                        }>
                          {(r) => (
                            <>
                              <div class="field-grid">
                                <Show when={frame().placement !== 'flow'}>
                                  <label>X<input type="number" value={r().x} onChange={numberChange('layout:x', () => r().x, -Infinity, (x) => rectEdit({ x }))} /></label>
                                  <label>Y<input type="number" value={r().y} onChange={numberChange('layout:y', () => r().y, -Infinity, (y) => rectEdit({ y }))} /></label>
                                </Show>
                                <label>W<input type="number" min="0" value={r().width} onChange={numberChange('layout:width', () => r().width, 0, (width) => rectEdit({ width }))} /></label>
                                <label>H<input type="number" min="0" value={r().height} onChange={numberChange('layout:height', () => r().height, 0, (height) => rectEdit({ height }))} /></label>
                              </div>
                              <FieldError field="layout:" prefix />
                              <button class="button small ghost" onClick={() => commit(clearRects(document(), node().id), { node: node().id })}>Clear position</button>
                            </>
                          )}
                        </Show>
                        <Show when={!isLeaf()}>
                          <label class="checkbox">
                            <input type="checkbox" checked={(node().flow ?? []).length > 0} onChange={(e) => commit(setFlowEnabled(document(), node().id, e.currentTarget.checked), { node: node().id })} />
                            Flow layout for children
                          </label>
                          <Show when={flow()}>
                            {(rule) => (
                              <div class="field-grid">
                                <label>Direction
                                  <select value={rule().direction} onChange={(e) => editFlow({ direction: e.currentTarget.value as FlowRule['direction'] })}>
                                    <option value="column">Column</option>
                                    <option value="row">Row</option>
                                  </select>
                                </label>
                                <label>Wrap
                                  <select value={rule().wrap ? 'wrap' : 'nowrap'} onChange={(e) => editFlow({ wrap: e.currentTarget.value === 'wrap' })}>
                                    <option value="nowrap">No wrap</option>
                                    <option value="wrap">Wrap</option>
                                  </select>
                                </label>
                                <label>Gap<input type="number" min="0" value={rule().gap ?? 0} onChange={numberChange('flow:gap', () => rule().gap ?? 0, 0, (gap) => flowEdit({ gap }))} /></label>
                                <label>Padding<input type="number" min="0" value={rule().padding ?? 0} onChange={numberChange('flow:padding', () => rule().padding ?? 0, 0, (padding) => flowEdit({ padding }))} /></label>
                                <label>Align
                                  <select value={rule().align ?? 'stretch'} onChange={(e) => editFlow({ align: e.currentTarget.value as FlowRule['align'] })}>
                                    <option value="stretch">Stretch</option>
                                    <option value="start">Start</option>
                                    <option value="center">Center</option>
                                    <option value="end">End</option>
                                  </select>
                                </label>
                                <label>Justify
                                  <select value={rule().justify ?? 'start'} onChange={(e) => editFlow({ justify: e.currentTarget.value as FlowRule['justify'] })}>
                                    <option value="start">Start</option>
                                    <option value="center">Center</option>
                                    <option value="end">End</option>
                                    <option value="space-between">Space between</option>
                                  </select>
                                </label>
                              </div>
                            )}
                          </Show>
                          <FieldError field="flow:" prefix />
                        </Show>
                      </>
                    );
                  }}
                </Show>
              </div>
              <div class="property-section">
                <h3>Content</h3>
                {/* Keyed by property name (a string compares by value), so typing re-renders the value
                    but keeps the same input, and focus, in place. */}
                <For each={editablePropertyKeys(node().properties)} fallback={<p class="layout-note">No text properties to edit.</p>}>
                  {(key) => {
                    const field = () => propertyField(node().id, key);
                    const saved = () => String(node().properties?.[key] ?? '');
                    return (
                      <label>{key}
                        <input
                          name={key}
                          value={saved()}
                          aria-invalid={fieldError()?.field === field()}
                          onInput={(event) => updateNodeProperty(key, event.currentTarget.value)}
                          onChange={(event) => revertIfInvalid(field(), event.currentTarget, saved())}
                        />
                        <FieldError field={field()} />
                      </label>
                    );
                  }}
                </For>
              </div>
              <button class="button danger" onClick={deleteSelectedNode}>Delete element</button>
            </>
          )}
        </Show>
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
      <Show when={projectsOpen()}>
        <div class="modal-backdrop" onMouseDown={() => setProjectsOpen(false)}>
          <div class="modal projects-modal" role="dialog" aria-label="Projects" onMouseDown={(event) => event.stopPropagation()}>
            <div class="modal-heading">
              <h2>Projects</h2>
              <button class="icon-button" aria-label="Close" onClick={() => setProjectsOpen(false)}>×</button>
            </div>
            <div class="projects-actions">
              <button class="button primary" onClick={() => newProject('blank')}>New blank project</button>
              <button class="button ghost" onClick={() => newProject('sample')}>New from sample</button>
            </div>
            <Show when={projectsError()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
            <Show when={!persistent}>
              <p class="import-warning">This browser is not letting the editor use storage, so projects last only until this tab closes. Export anything you want to keep.</p>
            </Show>
            <ul class="project-list">
              <For each={projects()}>
                {(meta) => (
                  <li class="project-row" classList={{ current: meta.id === project().id }} data-project-id={meta.id}>
                    <Show when={renaming() === meta.id} fallback={
                      <div class="project-info">
                        <strong>{meta.name}</strong>
                        <small>{meta.id === project().id ? 'Open now · ' : ''}Edited {describeAge(meta.updatedAt)}</small>
                      </div>
                    }>
                      <input
                        class="project-rename"
                        aria-label="Project name"
                        value={meta.name}
                        ref={(el) => queueMicrotask(() => { el.focus(); el.select(); })}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') renameProject(meta.id, event.currentTarget.value);
                          else if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); }
                        }}
                        onBlur={(event) => { if (renaming() === meta.id) renameProject(meta.id, event.currentTarget.value); }}
                      />
                    </Show>
                    <Show when={confirmDelete() === meta.id} fallback={
                      <div class="project-buttons">
                        <button class="button small" onClick={() => openProject(meta.id)} disabled={meta.id === project().id}>Open</button>
                        <button class="button small ghost" onClick={() => setRenaming(meta.id)}>Rename</button>
                        <button class="button small ghost" onClick={() => duplicateProject(meta.id)}>Duplicate</button>
                        <button class="button small ghost danger-text" onClick={() => deleteProject(meta.id)}>Delete</button>
                      </div>
                    }>
                      <div class="project-buttons confirm-delete" role="alert">
                        <span>Delete for good?</span>
                        <button class="button small ghost" onClick={() => setConfirmDelete(null)}>Keep</button>
                        <button class="button small primary confirm" onClick={() => deleteProject(meta.id)}>Delete project</button>
                      </div>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </div>
      </Show>
      <Show when={publishReport()}>
        {(report) => (
          <div class="modal-backdrop" onMouseDown={() => setPublishReport(null)}>
            <div class="modal" role="dialog" aria-label="Publish report" onMouseDown={(event) => event.stopPropagation()}>
              <div class="modal-heading">
                <h2>{report().ok ? 'Ready to publish' : 'Cannot publish'}</h2>
                <button class="icon-button" aria-label="Close" onClick={() => setPublishReport(null)}>×</button>
              </div>
              <div class="publish-body">
                <Show when={report().errors.length > 0}>
                  <ul class="issues errors" data-testid="publish-errors">
                    <For each={report().errors}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                  <p class="publish-note">Nothing was published. Fix these and try again.</p>
                </Show>
                <Show when={report().ok}>
                  <ul class="published-files" data-testid="publish-files">
                    <For each={report().files}>{(file) => <li><code>{file.path}</code></li>}</For>
                  </ul>
                </Show>
                <Show when={report().warnings.length > 0}>
                  <ul class="issues warnings" data-testid="publish-warnings">
                    <For each={report().warnings}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                </Show>
              </div>
              <div class="modal-actions">
                <button class="button ghost" onClick={() => setPublishReport(null)}>Close</button>
                <Show when={report().ok}>
                  <button class="button primary" onClick={downloadSite}>Download site.zip</button>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
    </main>
  );
}
