import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount } from 'solid-js';
import {
  addContentItem,
  addNodeToParent,
  createEmptyDocument,
  createAndValidateDocument,
  createUniqueId,
  getContentItem,
  getContentItemErrors,
  getContentListingErrors,
  getDocumentErrors,
  getNodeErrors,
  parseDocument,
  removeContentItem,
  removeNodeWithDescendants,
  serializeDocument,
  type ContentKind,
  type Node,
  type Page,
  type NodeType,
  type SiteDocument,
  type ValidationIssue,
} from '@portfolio-blog/document';
import { createZip, fetchAsset, loadAssets, publishSite, type PublishResult } from '@portfolio-blog/publisher';
import {
  ACCEPTED_IMAGE_TYPES,
  DEFAULT_ASSET_SERVER,
  clearImage,
  describeAsset,
  hasBundlableImages,
  imageAssets,
  normalizeServerUrl,
  placeAsset,
  thumbnailUrl,
  uploadImage,
  type AssetServerSettings,
} from './assets.js';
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
  ContentList,
  ContentProperties,
  ContentWorkspace,
  type CommitCheck,
  type ContentEditorApi,
  type ContentSelection,
} from './ContentEditor';
import { StylePanel } from './StylePanel';
import {
  COMPONENT_VIEW_PAGE,
  componentName,
  componentView,
  deleteComponent,
  detachInstance,
  insertInstance,
  instanceTarget,
  instancesOf,
  isComponent,
  listComponents,
  makeComponent,
  wouldContainItself,
} from './components';
import {
  depthBelow,
  duplicateNode,
  insertChild,
  insertionPoint,
  moveAmongSiblings,
  siblingIndex,
} from './tree-editing';
import {
  INDEX_KEY,
  PROJECT_KEY_PREFIX,
  ProjectStore,
  UNSAVED_PROJECT_ID,
  describeAge,
  memoryStorage,
  openInitialProject,
  revisionOf,
  slugify,
  type ProjectMeta,
  type StorageLike,
} from './projects';

/** Where each project's site address (used for the sitemap and RSS feed) is remembered, by project id. */
const SITE_URL_KEY_PREFIX = 'portfolio-builder-site-url:';
/** The asset pipeline's address and upload token, shared by every project. */
const ASSET_SERVER_KEY = 'portfolio-builder-asset-server';

/** How long typing must pause before the document is written to localStorage. */
const SAVE_DELAY_MS = 400;
/** Shown beside a number field holding text that is not a number. */
const NOT_A_NUMBER_MESSAGE = 'Not saved: enter a number.';
const STORAGE_FULL_MESSAGE = 'Not saved: the browser’s storage is full or unavailable';
const DELETED_ELSEWHERE_MESSAGE = 'Not saved: this project was deleted in another tab';
const NEWER_ELSEWHERE_MESSAGE = 'Not saved: another tab saved newer changes to this project';
const REVERTED_MESSAGE = 'That value was not valid, so the field is back to its last saved value.';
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

/** Properties edited by their own control (or not at all), not as a text field in Content. */
const HIDDEN_PROPERTIES = new Set(['interactive.kind', 'component.component', 'image.assetId']);

/** Starting properties for each interactive kind, filled in when the kind is switched to. */
const KIND_DEFAULTS: Record<string, Record<string, unknown>> = {
  link: { href: '/' },
  disclosure: { summary: 'Details' },
};

/** A short glyph for a node type in the Layers list and the Properties header. */
function typeIcon(node: Node): string {
  switch (node.type) {
    case 'heading': return 'H';
    case 'text': return 'T';
    case 'image': return '▨';
    case 'button': return '▭';
    case 'component': return '◇';
    case 'interactive': return node.properties?.kind === 'disclosure' ? '▸' : '↗';
    default: return '□';
  }
}

/** What an element is called in the Layers list. */
function layerName(doc: SiteDocument, node: Node): string {
  const target = instanceTarget(node);
  if (target !== null) return componentName(doc.nodes[target]);
  const props = node.properties ?? {};
  for (const key of ['label', 'text', 'summary', 'alt'] as const) {
    const value = props[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return node.type;
}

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
  const [publishReport, setPublishReport] = createSignal<PublishResult | null>(null);
  /** The public address the open project is published at; empty when not set. */
  const readSiteUrl = (id: string): string => {
    try {
      return storage.getItem(SITE_URL_KEY_PREFIX + id) ?? '';
    } catch {
      return '';
    }
  };
  const [siteUrl, setSiteUrl] = createSignal(readSiteUrl(initial.meta.id));
  const readAssetServer = (): AssetServerSettings => {
    try {
      const saved: unknown = JSON.parse(storage.getItem(ASSET_SERVER_KEY) ?? 'null');
      if (saved && typeof saved === 'object') {
        const { url, token } = saved as Record<string, unknown>;
        return { url: typeof url === 'string' ? url : DEFAULT_ASSET_SERVER, token: typeof token === 'string' ? token : '' };
      }
    } catch {
      // Unreadable settings mean the defaults.
    }
    return { url: DEFAULT_ASSET_SERVER, token: '' };
  };
  const [assetServer, setAssetServer] = createSignal(readAssetServer());
  const [uploading, setUploading] = createSignal(false);
  const [uploadError, setUploadError] = createSignal<string | null>(null);
  /** Whether a published site carries its own copies of the images (on by default). */
  const [bundleImages, setBundleImages] = createSignal(true);
  const [downloading, setDownloading] = createSignal(false);
  const [downloadError, setDownloadError] = createSignal<string | null>(null);
  const [history, setHistory] = createSignal<History<SiteDocument>>(emptyHistory());
  /** The field whose last edit was rejected, and what to tell the user about it. */
  const [fieldError, setFieldError] = createSignal<{ field: string; message: string } | null>(null);

  /** The component open for editing; while set, the canvas shows it instead of the active page. */
  const [editingComponent, setEditingComponent] = createSignal<string | null>(null);
  /** The page id the canvas renders: the active page, or the made-up page holding the edited component. */
  const viewRoot = () => (editingComponent() ? COMPONENT_VIEW_PAGE : activePageId());
  const viewOf = (doc: SiteDocument) => {
    const id = editingComponent();
    return id ? componentView(doc, id) : doc;
  };
  const components = createMemo(() => listComponents(document()));

  const activePage = createMemo(() => document().pages[activePageId()]);
  const selectedNode = createMemo(() =>
    selectedNodeId() ? document().nodes[selectedNodeId()!] ?? null : null,
  );
  const visibleNodes = createMemo(() => {
    const doc = viewOf(document());
    return layerOrder(doc, viewRoot()).map((node) => ({ node, depth: depthBelow(doc, node.id, viewRoot()) }));
  });
  // An error belongs to the field it was shown beside; moving elsewhere clears it.
  createEffect(on([selectedNodeId, activePageId, editingComponent], () => setFieldError(null), { defer: true }));

  // While an element is dragged, the canvas shows this unsaved copy; it is committed on release.
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const shown = () => draft() ?? document();
  const shownView = createMemo(() => viewOf(shown()));

  // The canvas shows exactly what the shared renderer produces. Breakpoints are measured against the
  // preview frame (a container), not the browser window, so the Tablet and Mobile buttons really
  // exercise the responsive layout.
  const rendered = createMemo(() =>
    renderPage(shownView(), viewRoot(), { responsive: 'container', rootSelector: '.page-preview' }),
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
    return id
      ? `.page-preview [data-node-id="${CSS.escape(id)}"] { outline: 2px solid #ff5a36; outline-offset: 1px; }`
      : '';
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
    if (event.button !== 0 || !(event.target instanceof Element)) return;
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
    }), { check: { node: id } });
  }

  function flowEdit(patch: Partial<Omit<FlowRule, 'breakpoint'>>): SiteDocument | null {
    const id = selectedNodeId();
    return id ? patchFlow(document(), id, frameWidth(), patch) : null;
  }

  function editFlow(patch: Partial<Omit<FlowRule, 'breakpoint'>>) {
    const next = flowEdit(patch);
    const id = selectedNodeId();
    if (next && id) commit(next, { check: { node: id } });
  }

  /** A number from an input, or undefined while it is not one yet. */
  function numberFrom(input: string, min = -Infinity): number | undefined {
    const value = Number(input);
    return input.trim() === '' || !Number.isFinite(value) || value < min ? undefined : value;
  }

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
        refreshProjects();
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
    refreshProjects();
    return true;
  }

  /** "Keep this tab's version" after a conflict: saves it over what the other tab wrote. */
  function keepThisVersion() {
    saver.cancel();
    if (saveConflict() === 'deleted') createProject(project().name, document());
    else save(true);
  }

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
    savedRevision = revisionOf(meta);
    setSaveConflict(null);
    setHistory(emptyHistory<SiteDocument>());
    setActivePageId(Object.keys(doc.pages)[0] ?? '');
    setSelectedNodeId(null);
    setEditingComponent(null);
    setContentSelection(null);
    setFieldError(null);
    setPublishReport(null);
    setSiteUrl(readSiteUrl(meta.id));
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
    try {
      storage.removeItem(SITE_URL_KEY_PREFIX + id);
    } catch {
      // Only a convenience; nothing to do.
    }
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
    // Another tab added, renamed, deleted or saved a project. A null key means storage was cleared.
    const onStorage = (event: StorageEvent) => {
      if (event.key === INDEX_KEY || event.key === null) refreshProjects();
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

  /**
   * Validates and applies `next`, records the previous document for undo, and schedules a save.
   * Returns why `next` was rejected (changing nothing), or an empty list when it was applied.
   *
   * `check` says the edit changed only one node, post, project or listing of the current (already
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
    setFieldError(null);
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
    // Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z (or Ctrl+Y) undo and redo, Ctrl/Cmd+D duplicates, Delete
    // removes the selected element, and Escape closes a dialog or steps out of the selection.
    // Inside a text field the browser's own keys apply.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (importOpen()) closeImport();
        else if (projectsOpen()) setProjectsOpen(false);
        else if (publishReport()) setPublishReport(null);
        else if (selectedNodeId()) setSelectedNodeId(null);
        else if (editingComponent()) stopEditingComponent();
        else return;
        event.preventDefault();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable]')) return;
      // Shortcuts act on the canvas, not on whatever a dialog is showing.
      if (importOpen() || projectsOpen() || publishReport()) return;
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
    };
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
      if (fieldError()?.field === field) setFieldError(null);
      return true;
    }
    setFieldError({ field, message: issues === null ? rejection : `Not saved: ${describeIssues(issues)}` });
    return false;
  }

  /** When a field is left holding a rejected value, puts back what is saved and says so. */
  function revertIfInvalid(field: string, input: HTMLInputElement | HTMLTextAreaElement, saved: string) {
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
      if (value !== undefined && editField(field, apply(value), node === undefined ? undefined : { node })) return;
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

  function duplicateSelected() {
    const id = removableSelection();
    const copy = id ? duplicateNode(document(), id) : null;
    if (copy && commit(copy.document)) setSelectedNodeId(copy.id);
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
    if (commit(inserted.document)) setSelectedNodeId(inserted.id);
  }

  function detachSelected() {
    const id = selectedNodeId();
    const detached = id ? detachInstance(document(), id) : null;
    if (detached && commit(detached.document)) setSelectedNodeId(detached.id);
  }

  function renameComponent(id: string, name: string) {
    const component = document().nodes[id];
    if (!component) return;
    editField(`component:${id}:name`, {
      ...document(),
      nodes: { ...document().nodes, [id]: { ...component, properties: { ...component.properties, label: name } } },
    }, { node: id });
  }

  function deleteEditedComponent() {
    const id = editingComponent();
    if (!id || instancesOf(document(), id).length > 0) return;
    if (commit(deleteComponent(document(), id))) stopEditingComponent();
  }

  // ---------------------------------------------------------------------------
  // Interactive elements
  // ---------------------------------------------------------------------------

  /** Sets a property that is not typed as text (a kind, a checkbox), adding the new kind's defaults. */
  function setNodeProperties(patch: Record<string, unknown>) {
    const node = selectedNode();
    if (!node) return;
    const kindDefaults = typeof patch.kind === 'string' ? KIND_DEFAULTS[patch.kind] ?? {} : {};
    const properties = { ...kindDefaults, ...node.properties, ...patch };
    commit({ ...document(), nodes: { ...document().nodes, [node.id]: { ...node, properties } } }, { check: { node: node.id } });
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
      : null, { node: node.id });
  }

  /** What the Posts and Projects panels use to read and change the document. */
  const contentApi: ContentEditorApi = {
    document,
    editField,
    commit: (next, check) => commit(next, { check }),
    revertIfInvalid,
    isInvalid: (field) => fieldError()?.field === field,
    FieldError,
  };

  function openContent(selection: ContentSelection | null) {
    if (selection) setEditingComponent(null);
    setContentSelection(selection);
    setSelectedNodeId(null);
    setFieldError(null);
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
    const address = siteUrl().trim();
    const bundleAssets = bundleImages() && hasBundlableImages(document());
    const result = publishSite(document(), { ...(address === '' ? {} : { siteUrl: address }), ...(bundleAssets ? { bundleAssets } : {}) });
    setDownloadError(null);
    setPublishReport(result);
    setStatus(result.ok ? `Published ${result.pages.length} page(s)` : 'Publish failed');
  }

  /** Remembers the site address for this project and publishes again with it. */
  function changeSiteUrl(value: string) {
    setSiteUrl(value.trim());
    try {
      if (value.trim() === '') storage.removeItem(SITE_URL_KEY_PREFIX + project().id);
      else storage.setItem(SITE_URL_KEY_PREFIX + project().id, value.trim());
    } catch {
      // A full storage only means the address is asked for again next time.
    }
    publish();
  }

  /** Downloads the site as a zip, with copies of its images fetched from the asset server when they are bundled. */
  async function downloadSite() {
    const result = publishReport();
    if (!result?.ok || downloading()) return;
    setDownloadError(null);
    setDownloading(true);
    try {
      // Skip the HTTP cache: the canvas loaded these same URLs as plain images, and a cached copy saved without
      // CORS headers would make this cross-origin fetch fail.
      const images = await loadAssets(result.assets, (asset) => fetchAsset(asset, (url) => fetch(url, { cache: 'no-store' })));
      if (images.failures.length > 0) {
        const first = images.failures[0]!;
        setDownloadError(
          `${images.failures.length} image file(s) could not be fetched from the asset server, so nothing was downloaded ` +
          `(first: ${first.asset.file}: ${first.reason}). Check that the asset server is running, or turn off "Include images".`,
        );
        return;
      }
      const zip = createZip([...result.files, ...images.files], { folder: 'site' });
      download(new Blob([new Uint8Array(zip)], { type: 'application/zip' }), `${slugify(project().name)}-site.zip`);
    } finally {
      setDownloading(false);
    }
  }

  function changeBundleImages(value: boolean) {
    setBundleImages(value);
    publish();
  }

  // ---------------------------------------------------------------------------
  // Images
  // ---------------------------------------------------------------------------

  function changeAssetServer(patch: Partial<AssetServerSettings>) {
    const next = { ...assetServer(), ...patch };
    setAssetServer(next);
    try {
      storage.setItem(ASSET_SERVER_KEY, JSON.stringify(next));
    } catch {
      // A full storage only means the address is asked for again next time.
    }
  }

  /** Sends `file` to the asset pipeline and shows the result in the selected image element. */
  async function uploadToSelected(file: File) {
    const node = selectedNode();
    if (!node || node.type !== 'image' || uploading()) return;
    setUploadError(null);
    setUploading(true);
    setStatus(`Optimizing ${file.name}…`);
    try {
      const result = await uploadImage(assetServer(), file, file.name);
      if (!result.ok) {
        setUploadError(result.message);
        setStatus('Image not uploaded');
        return;
      }
      if (!document().nodes[node.id]) {
        setStatus('Image uploaded, but its element was deleted meanwhile');
        return;
      }
      const issues = tryCommit(placeAsset(document(), node.id, result.asset));
      if (issues.length > 0) setUploadError(`The image could not be added to the document: ${describeIssues(issues)}.`);
    } finally {
      setUploading(false);
    }
  }

  function useAsset(id: string) {
    const node = selectedNode();
    const asset = document().assets[id];
    if (!node || !asset) return;
    setUploadError(null);
    commit(placeAsset(document(), node.id, asset));
  }

  function removeImage() {
    const node = selectedNode();
    if (!node) return;
    setUploadError(null);
    commit(clearImage(document(), node.id));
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
        <div class="status" classList={{ warning: saveConflict() !== null }}><span class="status-dot" />{status()}</div>
        <div class="top-actions">
          <button class="button ghost" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={history().past.length === 0} onClick={undoEdit}>Undo</button>
          <button class="button ghost" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={history().future.length === 0} onClick={redoEdit}>Redo</button>
          <span class="top-divider" aria-hidden="true" />
          <button class="button ghost" onClick={() => setImportOpen(true)}>Import</button>
          <button class="button ghost" onClick={exportDocument}>Export</button>
          <button class="button primary" onClick={publish}>Publish</button>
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
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={pointerUp}
            // Links and disclosures on the canvas are for editing: a click selects, it does not follow or fold.
            onClick={(event) => { if (event.target instanceof Element && event.target.closest('a, summary')) event.preventDefault(); }}
          >
            <style>{rendered().css}</style>
            <style>{selectionCss()}</style>
            <Show when={editingComponent() || activePage()} fallback={<div class="empty-copy">Create a page to begin.</div>}>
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
        <Show when={contentSelection()}>
          {(selection) => <ContentProperties api={contentApi} selection={selection()} onDelete={deleteContent} />}
        </Show>
        <Show when={!contentSelection() && selectedNode()} fallback={<Show when={!contentSelection()}>{
          <Show when={editingComponent()} fallback={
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
            <button
              class="button danger"
              disabled={pageCount() === 1}
              title={pageCount() === 1 ? 'A site needs at least one page' : undefined}
              onClick={deleteActivePage}
            >Delete page</button>
          </>
          }>
            {(id) => {
              const field = () => `component:${id()}:name`;
              const uses = () => instancesOf(document(), id()).length;
              return (
                <>
                  <div class="property-section">
                    <h3>Component</h3>
                    <label>Name
                      <input
                        name="component-name"
                        value={componentName(document().nodes[id()])}
                        aria-invalid={fieldError()?.field === field()}
                        onInput={(event) => renameComponent(id(), event.currentTarget.value)}
                      />
                      <FieldError field={field()} />
                    </label>
                    <p class="layout-note">
                      {uses() === 0 ? 'Not used anywhere yet.' : `Used ${uses()} ${uses() === 1 ? 'time' : 'times'}.`} Select an element below to edit it; every instance follows.
                    </p>
                    <button class="button small" onClick={stopEditingComponent}>Done editing</button>
                  </div>
                  <button
                    class="button danger"
                    disabled={uses() > 0}
                    title={uses() > 0 ? 'Detach or delete its instances first' : undefined}
                    onClick={deleteEditedComponent}
                  >Delete component</button>
                  <Show when={uses() > 0}><p class="layout-note danger-note">To delete it, detach or delete its instances first.</p></Show>
                </>
              );
            }}
          </Show>
        }</Show>}>
          {(node) => (
            <>
              <div class="selected-summary">
                <span class="selected-icon">{typeIcon(node())}</span>
                <div>
                  <strong>{node().type === 'component' ? 'Component instance' : node().type === 'interactive' ? (node().properties?.kind === 'disclosure' ? 'Disclosure' : 'Link block') : node().type}</strong>
                  <small>{node().id}</small>
                </div>
              </div>
              <Show when={node().id !== editingComponent()}>
                <div class="property-section element-actions">
                  <button class="button small ghost" aria-label="Move up" title="Move up" disabled={siblingIndex(document(), node().id).index <= 0} onClick={() => moveSelected(-1)}>↑</button>
                  <button class="button small ghost" aria-label="Move down" title="Move down" disabled={siblingIndex(document(), node().id).index >= siblingIndex(document(), node().id).count - 1} onClick={() => moveSelected(1)}>↓</button>
                  <button class="button small ghost" title="Duplicate (Ctrl+D)" onClick={duplicateSelected}>Duplicate</button>
                  <Show when={node().type !== 'component'}>
                    <button class="button small ghost" title="Reuse this element: it becomes a component, and this one an instance of it" onClick={makeSelectedComponent}>Make component</button>
                  </Show>
                </div>
              </Show>
              <Show when={instanceTarget(node())}>
                {(target) => (
                  <div class="property-section">
                    <h3>Instance</h3>
                    <Show when={isComponent(document().nodes[target()])} fallback={<p class="layout-note">The component it shows was deleted, so it is empty.</p>}>
                      <p class="layout-note">Shows <strong>{componentName(document().nodes[target()])}</strong>. Edit the component to change every instance, or detach this one to edit it on its own.</p>
                      <button class="button small" onClick={() => editComponent(target())}>Edit component</button>{' '}
                      <button class="button small ghost" onClick={detachSelected}>Detach</button>
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={node().type === 'interactive'}>
                <div class="property-section">
                  <h3>Behaviour</h3>
                  <label>Kind
                    <select name="kind" value={String(node().properties?.kind ?? '')} onChange={(event) => setNodeProperties({ kind: event.currentTarget.value })}>
                      <option value="link">Link block: the whole element is one link</option>
                      <option value="disclosure">Disclosure: a summary that opens to show the content</option>
                    </select>
                  </label>
                  <Show when={node().properties?.kind === 'link'}>
                    <label class="checkbox">
                      <input type="checkbox" checked={node().properties?.newTab === true} onChange={(event) => setNodeProperties({ newTab: event.currentTarget.checked })} />
                      Open in a new tab
                    </label>
                  </Show>
                  <Show when={node().properties?.kind === 'disclosure'}>
                    <label class="checkbox">
                      <input type="checkbox" checked={node().properties?.open === true} onChange={(event) => setNodeProperties({ open: event.currentTarget.checked })} />
                      Open when the page loads
                    </label>
                  </Show>
                  <p class="layout-note">Add elements inside it by selecting it and using the Add buttons.</p>
                </div>
              </Show>
              <Show when={node().id !== editingComponent()} fallback={
                <div class="property-section"><p class="layout-note">A component has no position of its own: each instance is placed where it is used.</p></div>
              }>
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
                              <button class="button small ghost" onClick={() => commit(clearRects(document(), node().id), { check: { node: node().id } })}>Clear position</button>
                            </>
                          )}
                        </Show>
                        <Show when={!isLeaf()}>
                          <label class="checkbox">
                            <input type="checkbox" checked={(node().flow ?? []).length > 0} onChange={(e) => commit(setFlowEnabled(document(), node().id, e.currentTarget.checked), { check: { node: node().id } })} />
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
              </Show>
              <StylePanel
                api={contentApi}
                node={node()}
                width={frameWidth()}
                flowContainer={!LEAF_TYPES.has(node().type) && (node().flow ?? []).length > 0}
              />
              <Show when={node().type === 'image'}>
                <div class="property-section image-section">
                  <h3>Image</h3>
                  {(() => {
                    const shown = () => {
                      const id = node().properties?.assetId;
                      return typeof id === 'string' ? document().assets[id] : undefined;
                    };
                    return (
                      <>
                        <Show when={shown()} fallback={<p class="layout-note">Upload an image: the asset pipeline makes AVIF, WebP and JPEG copies at several widths, and the site loads the smallest one that is sharp.</p>}>
                          {(asset) => (
                            <div class="image-current">
                              <img src={thumbnailUrl(asset())} alt="" />
                              <span data-testid="image-asset">{describeAsset(asset())}</span>
                            </div>
                          )}
                        </Show>
                        <label class="button small upload-button" classList={{ disabled: uploading() }}>
                          {uploading() ? 'Optimizing…' : shown() ? 'Replace image…' : 'Upload image…'}
                          <input
                            type="file"
                            name="image-file"
                            accept={ACCEPTED_IMAGE_TYPES}
                            disabled={uploading()}
                            onChange={(event) => {
                              const file = event.currentTarget.files?.[0];
                              event.currentTarget.value = '';
                              if (file) void uploadToSelected(file);
                            }}
                          />
                        </label>{' '}
                        <Show when={shown()}>
                          <button class="button small ghost" onClick={removeImage}>Remove image</button>
                        </Show>
                        <Show when={uploadError()}>{(message) => <p class="field-error" role="alert">{message()}</p>}</Show>
                        <Show when={imageAssets(document()).filter((asset) => asset.id !== shown()?.id).length > 0}>
                          <label>Use an uploaded image
                            <select name="asset" value="" onChange={(event) => { if (event.currentTarget.value) useAsset(event.currentTarget.value); }}>
                              <option value="">Choose…</option>
                              <For each={imageAssets(document()).filter((asset) => asset.id !== shown()?.id)}>
                                {(asset) => <option value={asset.id}>{describeAsset(asset)}</option>}
                              </For>
                            </select>
                          </label>
                        </Show>
                        <details class="asset-server">
                          <summary>Asset server</summary>
                          <label>Address
                            <input
                              name="asset-server-url"
                              type="url"
                              value={assetServer().url}
                              aria-invalid={normalizeServerUrl(assetServer().url) === null}
                              onChange={(event) => changeAssetServer({ url: event.currentTarget.value.trim() })}
                            />
                          </label>
                          <label>Upload token
                            <input
                              name="asset-server-token"
                              type="password"
                              autocomplete="off"
                              value={assetServer().token}
                              placeholder="Only if the server has one"
                              onChange={(event) => changeAssetServer({ token: event.currentTarget.value.trim() })}
                            />
                          </label>
                          <small>Run it with <code>pb-assets serve</code> (in <code>website/services/asset-pipeline</code>).</small>
                        </details>
                      </>
                    );
                  })()}
                </div>
              </Show>
              <div class="property-section">
                <h3>Content</h3>
                {/* Keyed by property name (a string compares by value), so typing re-renders the value
                    but keeps the same input, and focus, in place. */}
                <For each={editablePropertyKeys(node().properties).filter((key) => !HIDDEN_PROPERTIES.has(`${node().type}.${key}`))} fallback={<p class="layout-note">No text properties to edit.</p>}>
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
              <Show when={node().id !== editingComponent()}>
                <button class="button danger" title="Delete (Del)" onClick={deleteSelectedNode}>Delete element</button>
              </Show>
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
                <label class="site-url">Site address
                  <input
                    name="site-url"
                    type="url"
                    placeholder="https://example.com"
                    value={siteUrl()}
                    onChange={(event) => changeSiteUrl(event.currentTarget.value)}
                  />
                  <small>Where the site will live. With it, the download also has a sitemap and an RSS feed of your posts.</small>
                </label>
                <Show when={hasBundlableImages(document())}>
                  <label class="checkbox">
                    <input type="checkbox" name="bundle-images" checked={bundleImages()} onChange={(event) => changeBundleImages(event.currentTarget.checked)} />
                    Include images in the site
                  </label>
                  <small class="publish-note">
                    {bundleImages()
                      ? 'The download carries its own copies of the images, fetched from the asset server.'
                      : 'Pages link to the images on the asset server, so it must stay reachable at its address.'}
                  </small>
                </Show>
                <Show when={report().errors.length > 0}>
                  <ul class="issues errors" data-testid="publish-errors">
                    <For each={report().errors}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                  <p class="publish-note">Nothing was published. Fix these and try again.</p>
                </Show>
                <Show when={report().ok}>
                  <ul class="published-files" data-testid="publish-files">
                    <For each={report().files}>{(file) => <li><code>{file.path}</code></li>}</For>
                    <Show when={report().assets.length > 0}>
                      <li><code>assets/</code> ({report().assets.length} image files)</li>
                    </Show>
                  </ul>
                </Show>
                <Show when={downloadError()}>{(message) => <p class="import-error" role="alert" data-testid="download-error">{message()}</p>}</Show>
                <Show when={report().warnings.length > 0}>
                  <ul class="issues warnings" data-testid="publish-warnings">
                    <For each={report().warnings}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                </Show>
              </div>
              <div class="modal-actions">
                <button class="button ghost" onClick={() => setPublishReport(null)}>Close</button>
                <Show when={report().ok}>
                  <button class="button primary" disabled={downloading()} onClick={() => void downloadSite()}>
                    {downloading() ? 'Fetching images…' : 'Download site.zip'}
                  </button>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
    </main>
  );
}
