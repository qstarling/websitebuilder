/**
 * Editing a vector on the canvas: the tool, edit mode, which shapes (and which anchor) are selected, the pen path
 * being drawn, and the gesture in progress, whose draft the canvas shows until it is released and committed as
 * one undo step. The tools themselves are pure (`vector-tools.ts`); the overlay that takes the presses is
 * `VectorOverlay.tsx`. The geometry module is loaded on demand, the first time a vector is selected or a drawing
 * tool picked, and editing waits for it.
 */

import { createMemo, createResource, createSignal, type Accessor } from 'solid-js';
import type { Node, SiteDocument, VectorShape } from '@portfolio-blog/document';
import type { Anchor, Guide, LayoutSolver, PathModel, Point, VectorGeometry } from '@portfolio-blog/layout';
import type { CommitOptions } from './history';
import type { Rect } from './layout-editing';
import {
  addShape,
  isVector,
  newShapeId,
  removeShapes,
  reorderShape,
  round3,
  setShapes,
  shapesOf,
  updateShapes,
  vectorNodeFromDrag,
  viewBoxOf,
  type Restack,
} from './vector-editing';
import {
  CLICK_DISTANCE,
  DEFAULT_SIDES,
  HIT_TOLERANCE_PX,
  TOOL_KEYS,
  anchorRefs,
  clampSides,
  drawnShape,
  gesturePreview,
  isDrawingTool,
  isShapeTool,
  nudgeAnchorPart,
  penAdd,
  penCloses,
  penDrag,
  penPoint,
  penShape,
  removeAnchor,
  selectDown,
  toggleSmooth,
  type AnchorRef,
  type Gesture,
  type Modifiers,
  type OverlayTarget,
  type ToolEnv,
  type ToolName,
} from './vector-tools';

/** Whether the vector geometry, loaded on its own when first needed, can be used yet. */
type VectorStatus = 'idle' | 'loading' | 'ready' | 'failed';

/** How far, in screen px, a point or box may be from a line and still snap to it. */
const SNAP_PX = 6;
/** How far a nudge moves, in viewBox units; Shift moves ten times as far. */
const NUDGE = 1;
/** Duplicates land this far (in viewBox units) from their originals, so they can be seen. */
const DUPLICATE_OFFSET = 10;
const PEN_NEEDS_A_VECTOR = 'Select or draw a vector first to use the pen.';

interface VectorDeps {
  document: Accessor<SiteDocument>;
  selectedNode: Accessor<Node | null>;
  setSelectedNodeId(id: string | null): void;
  commit(next: SiteDocument, options?: CommitOptions): boolean;
  setStatus(status: string): void;
  /** The layout solver, for snapping; snapping is off without it. */
  solver: Accessor<LayoutSolver | null>;
  /** Where a new element goes: the parent and the index among its children. */
  insertAt(): { parentId: string; index?: number };
  /** Where a parent's padding box starts, in page coordinates: a new vector's rect is relative to it. */
  originOf(parentId: string): Point;
  /** The breakpoint a new vector's rect is saved at. */
  breakpoint(): string;
  /** Asks before an edit that changes a shape's kind. */
  confirm(message: string): boolean;
}

export type VectorEditor = ReturnType<typeof createVectorEditor>;

/** Where the pointer last was during a gesture, so a key (a polygon's sides) can redraw it without a move. */
interface LastPointer {
  point: Point;
  event: PointerEvent;
}

/** A gesture with the pointer: a tool's own, or drawing a new vector node on the page. */
type Active =
  | { kind: 'tool'; gesture: Gesture; pointerId: number; last?: LastPointer; converted?: string[] }
  | { kind: 'node'; start: Point; pointerId: number; shapeId: string; last?: LastPointer };

/** Controls that Enter and Space act on themselves; the vector editor leaves those keys to them. */
const CONTROLS = 'button, a[href], [role="button"], summary, input, select, textarea';

function onControl(event: KeyboardEvent): boolean {
  const target = event.target as Element | null;
  return typeof target?.closest === 'function' && target.closest(CONTROLS) !== null && target.closest('.vector-overlay') === null;
}

const modifiers = (event: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): Modifiers => ({
  shift: event.shiftKey,
  alt: event.altKey,
  mod: event.ctrlKey || event.metaKey,
});

export function createVectorEditor(deps: VectorDeps) {
  const [tool, setToolSignal] = createSignal<ToolName>('select');
  /** Whether the tool stays picked after drawing one shape (its button was double-clicked). */
  const [sticky, setSticky] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [selection, setSelection] = createSignal<string[]>([]);
  const [anchor, setAnchor] = createSignal<AnchorRef | null>(null);
  /** The pen path being drawn, and whether the pointer is pulling its last anchor's handles. */
  const [pen, setPen] = createSignal<Anchor[] | null>(null);
  const [sides, setSides] = createSignal(DEFAULT_SIDES);
  const [draft, setDraft] = createSignal<SiteDocument | null>(null);
  const [marquee, setMarquee] = createSignal<Rect | null>(null);
  const [guides, setGuides] = createSignal<Guide[]>([]);
  let active: Active | null = null;
  let penPulling = false;
  /** The id of the vector a page drag is drawing, until it is committed. */
  let pendingNode: string | null = null;
  /** Screen px per viewBox unit, set by the overlay from its box. */
  let scale = 1;

  const node = createMemo(() => {
    const selected = deps.selectedNode();
    return isVector(selected) ? selected : null;
  });

  // Loaded the first time it is wanted, so an editor that never draws never downloads it.
  const [wanted, setWanted] = createSignal(false);
  // Nothing of the package is imported here up front: a static import would tie the editor's first chunk to it.
  const [loaded] = createResource(wanted, () =>
    import('@portfolio-blog/layout/vector')
      .then(async (module) => ({ geometry: await module.loadVectorGeometry(), snapBox: module.snapBox, snapPoint: module.snapPoint }))
      .catch((error: unknown) => {
        console.error('The vector geometry did not load; vector editing is off.', error);
        return null;
      }),
  );
  const geometry = (): VectorGeometry | undefined => loaded()?.geometry;
  const status = (): VectorStatus => (!wanted() ? 'idle' : loaded.loading ? 'loading' : loaded() ? 'ready' : 'failed');
  const want = () => setWanted(true);

  /** The node as the canvas shows it: the draft while a gesture runs. */
  const shownNode = () => {
    const id = node()?.id;
    return id ? (draft() ?? deps.document()).nodes[id] ?? null : null;
  };
  const shapes = createMemo(() => shapesOf(shownNode()));
  /** The single selected shape, when it is a path: the one whose points the direct tool edits. */
  const directShape = createMemo(() => {
    const ids = selection();
    const shape = ids.length === 1 ? shapes().find((s) => s.id === ids[0]) : undefined;
    return shape?.type === 'path' ? shape : null;
  });
  const directModel = createMemo<PathModel | null>(() => {
    const shape = directShape();
    const instance = geometry();
    if (!shape?.d || !instance) return null;
    try {
      return instance.normalizePath(shape.d).model;
    } catch {
      return null;
    }
  });

  function setTool(next: ToolName, keep = false) {
    if (isDrawingTool(next)) want();
    if (next !== 'pen') finishPen();
    setToolSignal(next);
    setSticky(keep);
    if (next !== 'direct') setAnchor(null);
  }

  function enter() {
    if (!node()) return false;
    want();
    setEditing(true);
    deps.setStatus('Editing the vector. Press Escape to finish.');
    return true;
  }

  /** Leaves edit mode, dropping anything half done; the vector stays selected. */
  function leave() {
    cancel();
    finishPen();
    setEditing(false);
    setSelection([]);
    setAnchor(null);
    if (tool() !== 'select' && !isDrawingTool(tool())) setToolSignal('select');
  }

  /** Called when the selected element changes: a different vector starts fresh, anything else leaves edit mode. */
  function selectedChanged() {
    cancel();
    finishPen();
    setSelection([]);
    setAnchor(null);
    if (node()) want();
    else setEditing(false);
  }

  /** Drops the gesture in progress and its draft, committing nothing. */
  function cancel() {
    active = null;
    penPulling = false;
    pendingNode = null;
    setDraft(null);
    setMarquee(null);
    setGuides([]);
  }

  function announce(ids: readonly string[]) {
    const count = ids.length;
    deps.setStatus(count === 0 ? 'No shapes selected' : count === 1 ? `Selected ${shapes().find((s) => s.id === ids[0])?.name ?? 'a shape'}` : `Selected ${count} shapes`);
  }

  function select(ids: string[]) {
    setSelection(ids);
    setAnchor(null);
    announce(ids);
  }

  /** Commits new shapes for the edited node, as one step (or one step per `group`). */
  function commitShapes(next: readonly VectorShape[], group?: string): boolean {
    const id = node()?.id;
    if (!id) return false;
    return deps.commit(setShapes(deps.document(), id, next), { group, check: { node: id } });
  }

  // ---------------------------------------------------------------------------
  // Snapping
  // ---------------------------------------------------------------------------

  /** Everything a moving point or box lines up with: the other shapes' boxes, the viewBox, and the edited path's other anchors. */
  function snapTargets(moving: readonly string[]): Rect[] {
    const instance = geometry();
    const current = node();
    if (!instance || !current) return [];
    const others = shapes().filter((shape) => !moving.includes(shape.id));
    const boxes = instance.shapeBounds(others).shapes.filter((box): box is Rect => box !== null);
    const model = directModel();
    const ref = anchor();
    const points = model ? anchorRefs(model).filter((r) => !ref || r.subpath !== ref.subpath || r.index !== ref.index).map((r) => {
      const a = model.subpaths[r.subpath]!.anchors[r.index]!;
      return { x: a.x, y: a.y, width: 0, height: 0 };
    }) : [];
    return [viewBoxOf(current), ...boxes, ...points];
  }

  function env(instance: VectorGeometry): ToolEnv {
    const unit = 1 / scale;
    const solver = deps.solver();
    const snapping = loaded();
    return {
      geometry: instance,
      shapes: shapesOf(node()),
      selection: selection(),
      unit,
      snapBox(box, moving) {
        if (!solver || !snapping) return box;
        const snapped = snapping.snapBox(solver, box, snapTargets(moving), SNAP_PX * unit);
        setGuides(snapped.guides);
        return snapped.box;
      },
      snapPoint(point, moving) {
        if (!solver || !snapping) return point;
        const snapped = snapping.snapPoint(solver, point, snapTargets(moving), SNAP_PX * unit);
        setGuides(snapped.guides);
        return snapped.point;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // The pointer, in the overlay (viewBox units)
  // ---------------------------------------------------------------------------

  function overlayDown(point: Point, target: OverlayTarget | null, event: PointerEvent): boolean {
    const instance = geometry();
    const current = node();
    if (!instance || !current || !editing()) return false;
    const toolEnv = env(instance);
    const mods = modifiers(event);
    const name = tool();
    if (name === 'pen') return penDown(instance, point, mods);
    if (isShapeTool(name)) {
      active = { kind: 'tool', pointerId: event.pointerId, gesture: { kind: 'draw', start: point, tool: name, id: newShapeId(toolEnv.shapes), sides: sides() } };
      return true;
    }
    if (name === 'direct') return directDown(instance, toolEnv, point, target, event);
    const started = selectDown(toolEnv, point, target, mods);
    select(started.selection);
    if (started.gesture) active = { kind: 'tool', pointerId: event.pointerId, gesture: started.gesture };
    return true;
  }

  function directDown(instance: VectorGeometry, toolEnv: ToolEnv, point: Point, target: OverlayTarget | null, event: PointerEvent): boolean {
    const shape = directShape();
    const model = directModel();
    if (target?.kind === 'anchor' && shape && model) {
      setAnchor(target.ref);
      active = { kind: 'tool', pointerId: event.pointerId, gesture: { kind: 'anchor', start: point, shapeId: shape.id, model, ref: target.ref } };
      return true;
    }
    const hit = instance.hitTestShapes(toolEnv.shapes, point.x, point.y, HIT_TOLERANCE_PX * toolEnv.unit);
    const hitShape = hit ? toolEnv.shapes[hit.index] : undefined;
    if (!hit || !hitShape) {
      select([]);
      return true;
    }
    if (hitShape.id !== shape?.id) {
      select([hitShape.id]);
      if (hitShape.type !== 'path') convertToPath(hitShape.id);
      return true;
    }
    // A press on the outline of the path being edited adds an anchor there.
    if (hit.part === 'stroke' && hit.subpath !== undefined && hit.segment !== undefined && hit.t !== undefined && hit.t > 0 && hit.t < 1) {
      const split = instance.splitSegment(shape.d ?? '', hit.subpath, hit.segment, hit.t);
      if (commitShapes(toolEnv.shapes.map((s) => (s.id === shape.id ? { ...s, d: split.d } : s)))) {
        setAnchor({ subpath: hit.subpath, index: split.anchor, part: 'anchor' });
        deps.setStatus('Added an anchor');
      }
    }
    return true;
  }

  function penDown(instance: VectorGeometry, point: Point, mods: Modifiers): boolean {
    const anchors = pen() ?? [];
    if (penCloses(anchors, point, HIT_TOLERANCE_PX * 2 / scale)) {
      finishPen(true);
      return true;
    }
    const at = penPoint(anchors, mods.mod ? point : env(instance).snapPoint(point, []), mods.shift);
    setPen(penAdd(anchors, at));
    penPulling = true;
    return true;
  }

  function overlayMove(point: Point, event: PointerEvent) {
    const instance = geometry();
    if (!instance) return;
    if (penPulling && pen()) {
      setPen(penDrag(pen()!, point));
      return;
    }
    if (!active || active.kind !== 'tool' || active.pointerId !== event.pointerId) return;
    if (active.gesture.kind === 'draw') active.gesture = { ...active.gesture, sides: sides() };
    active.last = { point, event };
    const preview = gesturePreview(env(instance), active.gesture, point, modifiers(event));
    active.converted = preview.converted;
    setSelection(preview.selection);
    setMarquee(preview.marquee);
    const id = node()?.id;
    setDraft(preview.changed && id ? setShapes(deps.document(), id, preview.shapes) : null);
  }

  function overlayUp(point: Point, event: PointerEvent) {
    penPulling = false;
    if (!active || active.kind !== 'tool' || active.pointerId !== event.pointerId) return;
    overlayMove(point, event);
    const finished = active.gesture;
    const converted = active.converted ?? [];
    const next = draft();
    cancel();
    if (finished.kind === 'marquee') announce(selection());
    if (!next || !deps.commit(next, { check: { node: node()!.id } })) return;
    if (finished.kind === 'draw' && !sticky()) setToolSignal('select');
    if (converted.length > 0) {
      const many = converted.length > 1;
      deps.setStatus(`Turned ${converted.length} rotated ${many ? 'shapes' : 'shape'} into ${many ? 'paths' : 'a path'} to stretch ${many ? 'them' : 'it'}`);
    }
  }

  /** A double-click: on a shape with the select tool, edits its points; on an anchor, makes it smooth or a corner. */
  function overlayDoubleClick(target: OverlayTarget | null) {
    if (tool() === 'select' && selection().length === 1) {
      setTool('direct');
      const shape = shapes().find((s) => s.id === selection()[0]);
      if (shape && shape.type !== 'path') convertToPath(shape.id);
      return;
    }
    const shape = directShape();
    const model = directModel();
    if (tool() !== 'direct' || target?.kind !== 'anchor' || !shape || !model) return;
    const geometryNow = geometry();
    if (!geometryNow) return;
    const d = geometryNow.pathToD(toggleSmooth(model, target.ref));
    commitShapes(shapes().map((s) => (s.id === shape.id ? { ...s, d } : s)));
  }

  // ---------------------------------------------------------------------------
  // The pointer on the page, with a drawing tool and no vector being edited
  // ---------------------------------------------------------------------------

  /** A press on the page with a shape tool and no vector in edit mode starts drawing a new vector. */
  function pagePress(point: Point, event: PointerEvent): boolean {
    if (event.button !== 0 || (editing() && node())) return false;
    // The pen draws inside a vector: it starts editing the selected one, or says what it needs.
    if (tool() === 'pen') {
      if (node()) enter();
      else deps.setStatus(PEN_NEEDS_A_VECTOR);
      return true;
    }
    if (!isShapeTool(tool())) return false;
    active = { kind: 'node', start: point, pointerId: event.pointerId, shapeId: newShapeId([]) };
    return true;
  }

  function pageMove(point: Point, event: PointerEvent) {
    if (active?.kind !== 'node' || active.pointerId !== event.pointerId) return;
    const name = tool();
    if (!isShapeTool(name)) return;
    const mods = modifiers(event);
    active.last = { point, event };
    const { start, shapeId } = active;
    if (Math.hypot(point.x - start.x, point.y - start.y) < CLICK_DISTANCE) {
      setDraft(null);
      return;
    }
    // The node is the box of the drag; the shape fills it (its viewBox is that box, in px).
    const box = { x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), width: Math.abs(point.x - start.x), height: Math.abs(point.y - start.y) };
    const at = deps.insertAt();
    const origin = deps.originOf(at.parentId);
    const local = { ...box, x: box.x - origin.x, y: box.y - origin.y };
    const made = vectorNodeFromDrag(deps.document(), at, local, deps.breakpoint(), (viewBox) =>
      drawnShape(name, shapeId, { x: 0, y: 0 }, { x: viewBox.width, y: viewBox.height }, { ...mods, alt: false }, sides())
      ?? { id: shapeId, type: 'rect', x: 0, y: 0, width: viewBox.width, height: viewBox.height });
    setDraft(made.document);
    pendingNode = made.nodeId;
  }

  function pageUp(point: Point, event: PointerEvent): boolean {
    if (active?.kind !== 'node' || active.pointerId !== event.pointerId) return false;
    pageMove(point, event);
    const next = draft();
    const id = pendingNode;
    cancel();
    pendingNode = null;
    if (!next || !id) return true;
    if (deps.commit(next, { check: { node: id } })) {
      deps.setSelectedNodeId(id);
      want();
      setEditing(true);
      if (!sticky()) setToolSignal('select');
      deps.setStatus('Drew a new vector');
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Edits that are not gestures
  // ---------------------------------------------------------------------------

  /** Finishes the pen path as a shape (closed or open), or drops it when it has fewer than two anchors. */
  function finishPen(closed = false) {
    const anchors = pen();
    setPen(null);
    penPulling = false;
    const instance = geometry();
    const id = node()?.id;
    if (!anchors || !instance || !id) return;
    const shape = penShape(instance, newShapeId(shapesOf(node())), anchors, closed);
    if (shape && deps.commit(addShape(deps.document(), id, shape), { check: { node: id } })) select([shape.id]);
  }

  function convertToPath(shapeId: string) {
    const instance = geometry();
    const shape = shapesOf(node()).find((s) => s.id === shapeId);
    if (!instance || !shape || shape.type === 'path') return;
    if (!deps.confirm(`Turn this ${shape.type} into a path to edit its points? It stays a path afterwards.`)) {
      setTool('select');
      return;
    }
    const id = node()!.id;
    deps.commit(updateShapes(deps.document(), id, [instance.shapeToPath(shape)]), { check: { node: id } });
  }

  function removeSelected(): boolean {
    const id = node()?.id;
    const instance = geometry();
    if (!id) return false;
    const ref = anchor();
    const shape = directShape();
    const model = directModel();
    if (tool() === 'direct' && ref && shape && model && instance) {
      const next = removeAnchor(model, ref);
      const remaining = next.subpaths.length === 0 ? removeShapes(deps.document(), id, [shape.id]) : null;
      const committed = remaining
        ? deps.commit(remaining, { check: { node: id } })
        : commitShapes(shapesOf(node()).map((s) => (s.id === shape.id ? { ...s, d: instance.pathToD(next) } : s)));
      if (committed) setAnchor(null);
      return true;
    }
    if (selection().length === 0) return false;
    if (deps.commit(removeShapes(deps.document(), id, selection()), { check: { node: id } })) select([]);
    return true;
  }

  function nudge(dx: number, dy: number): boolean {
    const id = node()?.id;
    const instance = geometry();
    if (!id || !instance) return false;
    const ref = anchor();
    const shape = directShape();
    const model = directModel();
    const group = `vector:${id}:nudge`;
    if (ref && shape && model) {
      const d = instance.pathToD(nudgeAnchorPart(model, ref, dx, dy));
      commitShapes(shapesOf(node()).map((s) => (s.id === shape.id ? { ...s, d } : s)), group);
      return true;
    }
    const chosen = shapesOf(node()).filter((s) => selection().includes(s.id));
    if (chosen.length === 0) return false;
    const moved = instance.transformShapes(chosen, { type: 'translate', dx, dy }).shapes;
    deps.commit(updateShapes(deps.document(), id, moved), { group, check: { node: id } });
    return true;
  }

  function restack(to: Restack): boolean {
    const id = node()?.id;
    const [shapeId] = selection();
    if (!id || selection().length !== 1 || !shapeId) return false;
    const next = reorderShape(deps.document(), id, shapeId, to);
    if (next) deps.commit(next, { check: { node: id } });
    return true;
  }

  function duplicate(): boolean {
    const id = node()?.id;
    const instance = geometry();
    const chosen = shapesOf(node()).filter((s) => selection().includes(s.id));
    if (!id || !instance || chosen.length === 0) return false;
    const taken = [...shapesOf(node())];
    const copies = instance.transformShapes(chosen, { type: 'translate', dx: DUPLICATE_OFFSET, dy: DUPLICATE_OFFSET }).shapes.map((shape) => {
      const copy = { ...shape, id: newShapeId(taken) };
      taken.push(copy);
      return copy;
    });
    if (deps.commit(setShapes(deps.document(), id, taken), { check: { node: id } })) select(copies.map((c) => c.id));
    return true;
  }

  /**
   * The vector editor's keys, tried before the editor's own (keyboard.ts): tool letters, Enter and Escape to step
   * in and out, Delete, arrows to nudge, Ctrl/Cmd+] and [ to restack, Ctrl/Cmd+D to duplicate and Ctrl/Cmd+A to
   * select every shape. Returns whether the key was used.
   */
  function key(event: KeyboardEvent): boolean {
    const mod = event.ctrlKey || event.metaKey;
    const current = node();
    const inEditMode = editing() && current !== null && status() === 'ready';
    if (event.key === 'Escape') return escape();
    if ((event.key === 'Enter' || event.key === ' ') && onControl(event)) return false;
    if (event.key === 'Enter') {
      if (pen()) {
        finishPen();
        return true;
      }
      return !inEditMode && current !== null ? enter() : false;
    }
    // Tool letters only with a vector selected; with nothing selected a letter is just a letter.
    if (current !== null && !mod && !event.altKey && event.key.length === 1) {
      const picked = TOOL_KEYS[event.key.toLowerCase()];
      if (!picked) return false;
      setTool(picked);
      return true;
    }
    const step = event.shiftKey ? NUDGE * 10 : NUDGE;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const arrow = arrows[event.key];
    if (arrow && !mod && drawingPolygon()) {
      changeSides(arrow[1] < 0 || arrow[0] > 0 ? 1 : -1);
      return true;
    }
    if (!inEditMode) return false;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (pen()) {
        const anchors = pen()!.slice(0, -1);
        setPen(anchors.length > 0 ? anchors : null);
        return true;
      }
      return removeSelected();
    }
    if (arrow && !mod) return nudge(round3(arrow[0]), round3(arrow[1]));
    if (!mod) return false;
    const lower = event.key.toLowerCase();
    if (event.key === ']' || event.key === '}') return restack(event.shiftKey ? 'front' : 'forward');
    if (event.key === '[' || event.key === '{') return restack(event.shiftKey ? 'back' : 'backward');
    if (lower === 'd') return duplicate();
    if (lower === 'a') {
      select(shapesOf(current).map((s) => s.id));
      return true;
    }
    return false;
  }

  /** Whether a polygon is being drawn, in the vector or as a new one on the page. */
  function drawingPolygon(): boolean {
    if (tool() !== 'polygon' || !active) return false;
    return active.kind === 'node' || active.gesture.kind === 'draw';
  }

  /** Changes a polygon's sides while it is drawn, and redraws it where the pointer is. */
  function changeSides(delta: number) {
    setSides(clampSides(sides() + delta));
    const last = active?.last;
    if (!last) return;
    if (active?.kind === 'node') pageMove(last.point, last.event);
    else overlayMove(last.point, last.event);
  }

  /** Escape steps out one level: the pen path, the gesture, the tool, the shape selection, then edit mode. */
  function escape(): boolean {
    if (pen()) {
      finishPen();
      return true;
    }
    if (active) {
      cancel();
      return true;
    }
    // A drawing tool is put down first, so a keyboard user always has a way back to Select.
    if (tool() !== 'select') {
      setTool('select');
      return true;
    }
    if (!editing() || !node()) return false;
    if (selection().length > 0) {
      select([]);
      return true;
    }
    leave();
    deps.setStatus('Finished editing the vector');
    return true;
  }

  return {
    tool,
    setTool,
    sticky,
    sides,
    setSides: (value: number) => setSides(clampSides(value)),
    editing: () => editing() && node() !== null,
    enter,
    leave,
    selectedChanged,
    node,
    shapes,
    selection,
    select,
    anchor,
    setAnchor,
    directShape,
    directModel,
    pen,
    marquee,
    guides,
    draft,
    status,
    geometry: () => geometry() ?? null,
    want,
    /** Whether a gesture is in progress: undo, redo and loading another tab's work wait until it ends. */
    busy: () => active !== null || penPulling,
    setScale(value: number) {
      if (value > 0 && Number.isFinite(value)) scale = value;
    },
    overlayDown,
    overlayMove,
    overlayUp,
    overlayDoubleClick,
    pagePress,
    pageMove,
    pageUp,
    finishPen,
    convertToPath,
    commitShapes,
    key,
    cancel,
  };
}
