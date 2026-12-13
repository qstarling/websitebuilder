/**
 * The page canvas: what it renders, where the layout solver puts every element, and pressing,
 * dragging and snapping elements on it. The frame itself is drawn by `Canvas.tsx`.
 */

import { createEffect, createMemo, createResource, createSignal, onCleanup, onMount, type Accessor } from 'solid-js';
import type { Node, SiteDocument } from '@portfolio-blog/document';
import type { Frame, Guide, LayoutSolver, PageLayout, Point } from '@portfolio-blog/layout';
import { renderPageStill } from '@portfolio-blog/renderer';
import type { CommitOptions } from './history';
import { activeBreakpoint, setRect, type Rect } from './layout-editing';
import { isElement } from './PreviewFrame';

type Sizes = Record<string, { width: number; height: number }>;

/** Whether the layout solver, loaded on its own after the editor starts, can place elements yet. */
export type SolverStatus = 'loading' | 'ready' | 'failed';

function sameSizes(a: Sizes, b: Sizes): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    const x = a[key]!;
    const y = b[key];
    return y !== undefined && Math.abs(x.width - y.width) < 0.01 && Math.abs(x.height - y.height) < 0.01;
  });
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

/**
 * The element a press on the canvas selects: the innermost node under it, except that inside a
 * component instance it is the outermost instance, since what is inside belongs to the component.
 */
function canvasTarget(target: Element): string | null {
  // The site header and footer are shown for context; they are edited from the Site tab.
  if (target.closest('[data-pb-chrome]')) return null;
  let element = target.closest('[data-node-id]');
  let chosen = element;
  while (element) {
    if (element.hasAttribute('data-component')) chosen = element;
    element = element.parentElement?.closest('[data-node-id]') ?? null;
  }
  return chosen?.getAttribute('data-node-id') ?? null;
}

// Links and disclosures on the canvas are for editing: a click selects, it does not follow or fold.
function canvasClick(event: MouseEvent) {
  if (isElement(event.target) && event.target.closest('a, summary')) event.preventDefault();
}

/** What the vector editor (`vector-state.ts`) needs from presses on the canvas, outside its own overlay. */
export interface CanvasVectorHooks {
  /** The vector editor's unsaved draft, shown in place of the document while it has one. */
  draft(): SiteDocument | null;
  /** A press on the page, in page coordinates: whether the vector editor took it (to draw a new vector). */
  pagePress(point: Point, event: PointerEvent): boolean;
  pageMove(point: Point, event: PointerEvent): void;
  /** Whether the vector editor took the release. */
  pageUp(point: Point, event: PointerEvent): boolean;
  /** Drops what a press on the page started, committing nothing. */
  cancel(): void;
  /** A double-click on a vector node, which starts editing its shapes. */
  editVector(id: string): void;
}

export interface CanvasDeps {
  document: Accessor<SiteDocument>;
  /** The document as the canvas shows it (the page, or the component being edited), and the page id to render. */
  viewOf(doc: SiteDocument): SiteDocument;
  viewRoot: Accessor<string>;
  /** The component being edited, shown without the site header and footer. */
  editingComponent: Accessor<string | null>;
  selectedNodeId: Accessor<string | null>;
  setSelectedNodeId(id: string | null): void;
  selectedNode: Accessor<Node | null>;
  commit(next: SiteDocument, options?: CommitOptions): boolean;
  /** The editor's shortcuts, which also apply while focus is in the canvas frame. */
  onKey(event: KeyboardEvent): void;
  vector?: CanvasVectorHooks;
}

export type CanvasState = ReturnType<typeof createCanvas>;

export function createCanvas(deps: CanvasDeps) {
  // While an element is dragged, the canvas shows this unsaved copy; it is committed on release.
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const shownView = createMemo(() => deps.viewOf(deps.vector?.draft() ?? draft() ?? deps.document()));

  // The canvas shows exactly what the shared renderer produces, in a sandboxed frame as wide as the
  // Desktop, Tablet or Mobile button says, so the page's breakpoints are measured against it.
  // Still: the canvas holds animations still, so it needs none of their CSS (the Animation panel previews one at a time).
  // The site header and footer show inert, out of the way of clicks, and not around a component being edited.
  const rendered = createMemo(() => renderPageStill(shownView(), deps.viewRoot(), { chrome: deps.editingComponent() ? 'off' : 'inert' }));

  // The layout solver knows where every element is at the frame's width, from the document alone:
  // it drives dragging, snapping and the numbers in the Layout panel. Text sizes it cannot work out
  // are read from the canvas and passed in. Its Wasm is most of the editor's code by size, so it is
  // loaded on its own after the editor shows; until then (or if it fails) elements cannot be dragged.
  const [solver] = createResource(() =>
    import('@portfolio-blog/layout')
      .then(({ loadLayoutSolver }) => loadLayoutSolver())
      .catch((error: unknown) => {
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
  const [pageOffset, setPageOffset] = createSignal<Point>({ x: 0, y: 0 }, { equals: (a, b) => a.x === b.x && a.y === b.y });
  const pageElement = () => canvasDoc()?.querySelector<HTMLElement>('main[data-page-id]') ?? null;
  const nodeElement = (id: string) => pageElement()?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`) ?? null;
  /** The element a node's rect is relative to: its parent's, or the page. */
  const parentElementOf = (id: string) => nodeElement(id)?.parentElement?.closest<HTMLElement>('[data-node-id], main[data-page-id]');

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
    const parent = parentElementOf(id);
    return parent ? paddingCorner(parent) : { x: 0, y: 0 };
  }

  function paddingCorner(element: HTMLElement): Point {
    const box = boxOf(element);
    return { x: box.x + element.clientLeft, y: box.y + element.clientTop };
  }

  /** Where a new child of `parentId` (a node or the page) has its rect measured from, relative to the page. */
  function originOfParent(parentId: string): Point {
    const parent = nodeElement(parentId) ?? pageElement();
    return parent ? paddingCorner(parent) : { x: 0, y: 0 };
  }

  /** A pointer event's position relative to the page. */
  function pointOnPage(event: PointerEvent): Point {
    const page = pageElement()?.getBoundingClientRect();
    return { x: event.clientX - (page?.x ?? 0), y: event.clientY - (page?.y ?? 0) };
  }

  /**
   * Whether a pointer event is over the site header or footer. They are inert, so presses on them land
   * on what is under them: this goes by where the pointer is, not by the event's target.
   */
  function onChrome(event: PointerEvent): boolean {
    for (const region of canvasDoc()?.querySelectorAll('[data-pb-chrome]') ?? []) {
      const box = region.getBoundingClientRect();
      if (event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom) return true;
    }
    return false;
  }

  function readWidths() {
    if (!previewEl) return;
    // The frame has no padding or border, so its client width is the viewport width its media queries see.
    setFrameWidth(previewEl.clientWidth);
    setPageWidth(pageElement()?.getBoundingClientRect().width ?? previewEl.clientWidth);
    readPageOffset();
  }

  /**
   * Where the page's corner is in the frame's overlay host, which also holds the site header above
   * it: overlays drawn in page coordinates are moved by this much.
   */
  function readPageOffset() {
    const main = pageElement();
    const host = main?.closest('.page-content');
    if (!main || !host) return setPageOffset({ x: 0, y: 0 });
    const page = main.getBoundingClientRect();
    const corner = host.getBoundingClientRect();
    setPageOffset({ x: page.x - corner.x, y: page.y - corner.y });
  }
  onMount(() => {
    readWidths();
    const observer = new ResizeObserver(readWidths);
    if (previewEl) observer.observe(previewEl);
    onCleanup(() => observer.disconnect());
  });
  // The site header can change height without the frame changing size (an image in it without set
  // dimensions loading, say), which moves the page: the header, footer and page are watched for it,
  // border box and all, anew each time the frame shows a new render.
  createEffect(() => {
    rendered();
    const doc = canvasDoc();
    if (!doc) return;
    const observer = new ResizeObserver(readPageOffset);
    // After the frame has put the render in, which it does in an effect of its own.
    const frame = requestAnimationFrame(() => {
      for (const element of doc.querySelectorAll('[data-pb-chrome], main[data-page-id]')) observer.observe(element, { box: 'border-box' });
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    });
  });

  const layout = createMemo<PageLayout | null>(() => {
    const instance = solver();
    const doc = shownView();
    if (!instance || pageWidth() <= 0 || !doc.pages[deps.viewRoot()]) return null;
    try {
      return instance.solve(doc, deps.viewRoot(), { width: pageWidth(), viewportWidth: frameWidth(), measured: measured() });
    } catch (error) {
      console.error(error);
      return null;
    }
  });
  const breakpoint = createMemo(() => activeBreakpoint(frameWidth()));
  const selectedFrame = createMemo(() => layout()?.frames.find((frame) => frame.id === deps.selectedNodeId()) ?? null);

  // After each render, read the sizes of content-sized elements (text, headings...) from the canvas.
  createEffect(() => {
    rendered();
    canvasDoc();
    const current = layout();
    if (!current) return;
    const ids = current.frames.filter((frame) => frame.contentSized).map((frame) => frame.id);
    const selected = deps.selectedNodeId();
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
        const element = nodeElement(id);
        if (!element) continue;
        const box = element.getBoundingClientRect();
        sizes[id] = { width: box.width, height: box.height };
      }
      setMeasured(sizes);
    });
  });
  const selectionCss = createMemo(() => {
    const id = deps.selectedNodeId();
    return id ? `main[data-page-id] [data-node-id="${CSS.escape(id)}"] { outline: 2px solid #ff5a36; outline-offset: 1px; }` : '';
  });

  // One handler on the frame: a press selects the innermost node under it, or clears the selection
  // when it lands on the frame itself (empty space around the page). Pressing on an
  // element placed by its rect also starts dragging it.
  let drag: Drag | null = null;

  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || !isElement(event.target)) return;
    // The vector overlay handles its own presses.
    if (event.target.closest('.vector-overlay')) return;
    // A drawing tool draws nothing from the site header or footer: a press there is an ordinary one.
    if (!onChrome(event) && deps.vector?.pagePress(pointOnPage(event), event)) {
      event.preventDefault();
      (event.currentTarget as Element).setPointerCapture(event.pointerId);
      return;
    }
    const id = canvasTarget(event.target);
    deps.setSelectedNodeId(id);
    const current = layout();
    const frame = id ? current?.frames.find((f) => f.id === id) : undefined;
    if (!id || !current || !frame || frame.placement !== 'absolute') return;
    event.preventDefault();
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    const parent = parentElementOf(id);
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
    deps.vector?.pageMove(pointOnPage(event), event);
    const instance = solver();
    if (!drag || !instance) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const { frame, origin } = drag;
    const moved = { x: frame.localX + dx, y: frame.localY + dy, width: frame.width, height: frame.height };
    const current = layout();
    if (!current) return;
    // Alt turns snapping off, as in most design tools.
    const snapped = event.altKey ? { box: moved, guides: [] } : instance.snap(current, drag.id, moved, { targets: drag.targets });
    setGuides(snapped.guides.map((guide) => guide.axis === 'x'
      ? { ...guide, at: guide.at + origin.x, from: guide.from + origin.y, to: guide.to + origin.y }
      : { ...guide, at: guide.at + origin.y, from: guide.from + origin.x, to: guide.to + origin.x }));
    setDraft(setRect(deps.document(), drag.id, drag.breakpoint, { ...snapped.box }));
  }

  function pointerUp(event: PointerEvent) {
    if (deps.vector?.pageUp(pointOnPage(event), event)) return;
    const finished = drag;
    const next = draft();
    reset();
    if (finished?.moved && next) deps.commit(next, { check: { node: finished.id } });
  }

  /** A cancelled press (the browser took the pointer) commits nothing. */
  function pointerCancel() {
    deps.vector?.cancel();
    reset();
  }

  /** Drops any drag in progress, without committing it. */
  function reset() {
    drag = null;
    setDraft(null);
    setGuides([]);
  }

  /** A double-click on a vector starts editing its shapes. */
  function doubleClick(event: MouseEvent) {
    // A press that started a drag captured the pointer, which sends the click to the frame's root: look under it.
    const under = canvasDoc()?.elementFromPoint(event.clientX, event.clientY) ?? null;
    if (!isElement(under) || under.closest('.vector-overlay')) return;
    const id = canvasTarget(under);
    if (id && deps.document().nodes[id]?.type === 'vector') deps.vector?.editVector(id);
  }

  // The canvas frame is a document of its own: presses and keys there are handled here.
  createEffect(() => {
    const doc = canvasDoc();
    if (!doc) return;
    const root = doc.documentElement;
    root.addEventListener('pointerdown', pointerDown);
    root.addEventListener('pointermove', pointerMove);
    root.addEventListener('pointerup', pointerUp);
    root.addEventListener('pointercancel', pointerCancel);
    root.addEventListener('click', canvasClick);
    root.addEventListener('dblclick', doubleClick);
    // After a press on the canvas, focus is in the frame; shortcuts still apply.
    doc.addEventListener('keydown', deps.onKey);
    onCleanup(() => {
      root.removeEventListener('pointerdown', pointerDown);
      root.removeEventListener('pointermove', pointerMove);
      root.removeEventListener('pointerup', pointerUp);
      root.removeEventListener('pointercancel', pointerCancel);
      root.removeEventListener('click', canvasClick);
      root.removeEventListener('dblclick', doubleClick);
      doc.removeEventListener('keydown', deps.onKey);
    });
  });

  /** Pins the selected element where it is now, so it can be dragged. */
  function positionFreely() {
    const id = deps.selectedNodeId();
    const frame = selectedFrame();
    const node = deps.selectedNode();
    const element = id ? nodeElement(id) : null;
    if (!id || !frame || !node || !element) return;
    // Pinned exactly where the canvas shows it now, relative to its parent.
    const box = boxOf(element);
    const origin = originOf(id);
    // With no rects yet, the first one applies at every width; later edits override it per breakpoint.
    const at = (node.layout ?? []).length === 0 ? 'base' : breakpoint().name;
    const inFlow = frame.placement === 'flow';
    deps.commit(setRect(deps.document(), id, at, {
      x: inFlow ? 0 : box.x - origin.x,
      y: inFlow ? 0 : box.y - origin.y,
      width: box.width || 120,
      height: box.height || 40,
    }), { check: { node: id } });
  }

  return {
    rendered,
    solverStatus: (): SolverStatus => (solver.loading ? 'loading' : solver() ? 'ready' : 'failed'),
    guides,
    selectedBox,
    /** Where the page's corner is in the frame, below the site header: the overlays are drawn from it. */
    pageOffset,
    selectionCss,
    frameWidth,
    breakpoint,
    selectedFrame,
    positionFreely,
    originOfParent,
    /** The layout solver, once it has loaded; snapping in the vector editor uses it too. */
    solver: (): LayoutSolver | null => solver() ?? null,
    /** Whether an element is being dragged: undo, redo and loading another tab's work wait until it is dropped. */
    dragging: () => drag !== null,
    reset,
    setPreviewElement: (element: HTMLElement) => { previewEl = element; },
    setCanvasDoc,
  };
}
