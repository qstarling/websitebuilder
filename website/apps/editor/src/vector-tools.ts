/**
 * The vector tools as pure pointer state machines: a press starts a gesture, each move turns it into the shapes
 * to show (a draft), and the release commits that draft. Coordinates are in the vector's viewBox units. The
 * geometry (hit tests, transforms, path data) comes from the vector geometry module, and snapping from the caller,
 * so these are tested without a browser. `vector-state.ts` drives them from the canvas.
 */

import type { VectorShape } from '@portfolio-blog/document';
import type { Anchor, PathModel, Point, ShapeTransform, VectorGeometry } from '@portfolio-blog/layout';
import type { Rect } from './layout-editing';
import { round3 } from './vector-editing';

export type ToolName = 'select' | 'direct' | 'rect' | 'ellipse' | 'line' | 'polygon' | 'pen';
type ShapeTool = 'rect' | 'ellipse' | 'line' | 'polygon';

/** The key that picks each tool, as in most drawing apps. */
export const TOOL_KEYS: Readonly<Record<string, ToolName>> = { v: 'select', a: 'direct', r: 'rect', o: 'ellipse', l: 'line', y: 'polygon', p: 'pen' };

export const TOOLS: readonly { name: ToolName; label: string; key: string }[] = [
  { name: 'select', label: 'Select', key: 'V' },
  { name: 'direct', label: 'Edit points', key: 'A' },
  { name: 'rect', label: 'Rectangle', key: 'R' },
  { name: 'ellipse', label: 'Ellipse', key: 'O' },
  { name: 'line', label: 'Line', key: 'L' },
  { name: 'polygon', label: 'Polygon', key: 'Y' },
  { name: 'pen', label: 'Pen', key: 'P' },
];

export const isShapeTool = (tool: ToolName): tool is ShapeTool => tool === 'rect' || tool === 'ellipse' || tool === 'line' || tool === 'polygon';
export const isDrawingTool = (tool: ToolName): boolean => isShapeTool(tool) || tool === 'pen';

/** Shift keeps proportions (or snaps angles), Alt works from the centre, Ctrl/Cmd suspends snapping. */
export interface Modifiers {
  shift: boolean;
  alt: boolean;
  mod: boolean;
}

export const DEFAULT_SIDES = 6;
const MIN_SIDES = 3;
const MAX_SIDES = 24;
/** Smaller than this (in screen px) a drag is a click. */
export const CLICK_DISTANCE = 3;
/** A scale factor is never closer to 0 than this, which would collapse the shapes. */
const MIN_SCALE = 1e-3;

/** The paint a new shape starts with: lines and pen paths are strokes, the rest are filled. */
const FILLED = { fill: '#c9c4ba', stroke: 'none' };
const STROKED = { fill: 'none', stroke: '#171717', strokeWidth: 2 };

export const clampSides = (sides: number): number => Math.min(MAX_SIDES, Math.max(MIN_SIDES, Math.round(sides)));

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** `to`, moved onto the nearest multiple of `step` degrees around `from`, at the same distance. */
function snapAngle(from: Point, to: Point, step = 45): Point {
  const length = distance(from, to);
  const angle = (Math.round((Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI / step) * step * Math.PI) / 180;
  return { x: from.x + Math.cos(angle) * length, y: from.y + Math.sin(angle) * length };
}

/** The box a drag from `from` to `to` draws: Shift makes it square, Alt grows it from `from` as the centre. */
export function dragBox(from: Point, to: Point, mods: Modifiers): Rect {
  let dx = to.x - from.x;
  let dy = to.y - from.y;
  if (mods.shift) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * side;
    dy = Math.sign(dy || 1) * side;
  }
  const [x0, x1] = mods.alt ? [from.x - dx, from.x + dx] : [from.x, from.x + dx];
  const [y0, y1] = mods.alt ? [from.y - dy, from.y + dy] : [from.y, from.y + dy];
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
}

/** The corners of a regular polygon in `box`, the first at the top. */
export function polygonPoints(box: Rect, sides: number): [number, number][] {
  const n = clampSides(sides);
  const [cx, cy, rx, ry] = [box.x + box.width / 2, box.y + box.height / 2, box.width / 2, box.height / 2];
  return Array.from({ length: n }, (_, i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [round3(cx + Math.cos(angle) * rx), round3(cy + Math.sin(angle) * ry)];
  });
}

/** The shape a drag with a shape tool draws, or `null` when the drag is too small to be one. */
export function drawnShape(tool: ShapeTool, id: string, from: Point, to: Point, mods: Modifiers, sides = DEFAULT_SIDES, minimum = 0.5): VectorShape | null {
  if (tool === 'line') {
    const end = mods.shift ? snapAngle(from, to) : to;
    const start = mods.alt ? { x: 2 * from.x - end.x, y: 2 * from.y - end.y } : from;
    if (distance(start, end) < minimum) return null;
    return { id, type: 'line', points: [[round3(start.x), round3(start.y)], [round3(end.x), round3(end.y)]], ...STROKED };
  }
  const box = dragBox(from, to, mods);
  if (box.width < minimum || box.height < minimum) return null;
  if (tool === 'rect') {
    return { id, type: 'rect', x: round3(box.x), y: round3(box.y), width: round3(box.width), height: round3(box.height), ...FILLED };
  }
  if (tool === 'ellipse') {
    const [rx, ry] = [box.width / 2, box.height / 2];
    return { id, type: 'ellipse', cx: round3(box.x + rx), cy: round3(box.y + ry), rx: round3(rx), ry: round3(ry), ...FILLED };
  }
  return { id, type: 'polygon', points: polygonPoints(box, sides), ...FILLED };
}

// =============================================================================
// Select: move, resize and rotate the selected shapes
// =============================================================================

export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export const HANDLES: readonly Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** Where a handle sits on a box, as fractions of its width and height. */
export function handlePosition(box: Rect, handle: Handle): Point {
  const fx = handle.includes('w') ? 0 : handle.includes('e') ? 1 : 0.5;
  const fy = handle.includes('n') ? 0 : handle.includes('s') ? 1 : 0.5;
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

const opposite = (handle: Handle) => handle.replace(/[nsew]/g, (c) => ({ n: 's', s: 'n', e: 'w', w: 'e' })[c]!) as Handle;

/** A factor, kept away from 0 so a drag through the opposite edge flips the shapes instead of collapsing them. */
function factor(moved: number, original: number): number {
  if (original === 0) return 1;
  const value = moved / original;
  return Math.abs(value) < MIN_SCALE ? Math.sign(value || 1) * MIN_SCALE : value;
}

/**
 * The scale a drag of `handle` from `start` to `current` makes of `box`: about the opposite handle, or the centre
 * with Alt. Shift keeps the proportions.
 */
export function resizeTransform(box: Rect, handle: Handle, start: Point, current: Point, mods: Modifiers): ShapeTransform {
  const origin = mods.alt ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : handlePosition(box, opposite(handle));
  const grip = handlePosition(box, handle);
  const moved = { x: grip.x + current.x - start.x, y: grip.y + current.y - start.y };
  const horizontal = handle.includes('e') || handle.includes('w');
  const vertical = handle.includes('n') || handle.includes('s');
  let sx = horizontal ? factor(moved.x - origin.x, grip.x - origin.x) : 1;
  let sy = vertical ? factor(moved.y - origin.y, grip.y - origin.y) : 1;
  if (mods.shift) {
    const size = horizontal && vertical ? Math.max(Math.abs(sx), Math.abs(sy)) : Math.abs(horizontal ? sx : sy);
    sx = Math.sign(sx) * size;
    sy = Math.sign(sy) * size;
  }
  return { type: 'scale', sx, sy, origin };
}

/** The angle, in degrees, a drag from `start` to `current` turns about `centre`; Shift snaps it to 15°. */
export function rotationAngle(centre: Point, start: Point, current: Point, shift: boolean): number {
  const angle = (point: Point) => Math.atan2(point.y - centre.y, point.x - centre.x);
  const degrees = ((angle(current) - angle(start)) * 180) / Math.PI;
  return shift ? Math.round(degrees / 15) * 15 : degrees;
}

/** How far a move goes; Shift keeps it on the axis it mostly follows. */
function moveDelta(start: Point, current: Point, shift: boolean): Point {
  const dx = current.x - start.x;
  const dy = current.y - start.y;
  if (!shift) return { x: dx, y: dy };
  return Math.abs(dx) >= Math.abs(dy) ? { x: dx, y: 0 } : { x: 0, y: dy };
}

// =============================================================================
// Direct selection: anchors and handles of a path
// =============================================================================

export type AnchorPart = 'anchor' | 'in' | 'out';

export interface AnchorRef {
  subpath: number;
  index: number;
  part: AnchorPart;
}

const sameRef = (a: AnchorRef, b: AnchorRef) => a.subpath === b.subpath && a.index === b.index;

/** Every anchor of a model, in order: what Tab steps through. */
export function anchorRefs(model: PathModel): AnchorRef[] {
  return model.subpaths.flatMap((sub, subpath) => sub.anchors.map((_, index) => ({ subpath, index, part: 'anchor' as const })));
}

function anchorAt(model: PathModel, ref: AnchorRef): Anchor | undefined {
  return model.subpaths[ref.subpath]?.anchors[ref.index];
}

/** The position of an anchor or one of its handles. */
function partPosition(model: PathModel, ref: AnchorRef): Point | undefined {
  const anchor = anchorAt(model, ref);
  if (!anchor) return undefined;
  return ref.part === 'anchor' ? { x: anchor.x, y: anchor.y } : anchor[ref.part];
}

const shift = (p: Point | undefined, dx: number, dy: number) => (p ? { x: p.x + dx, y: p.y + dy } : undefined);
const reflect = (p: Point, centre: Point): Point => ({ x: 2 * centre.x - p.x, y: 2 * centre.y - p.y });

/** Whether an anchor's handles point in exactly opposite directions, so the curve passes through it smoothly. */
export function isSmooth(anchor: Anchor): boolean {
  if (!anchor.in || !anchor.out) return false;
  const a = Math.atan2(anchor.in.y - anchor.y, anchor.in.x - anchor.x);
  const b = Math.atan2(anchor.out.y - anchor.y, anchor.out.x - anchor.x);
  const turn = Math.abs(Math.abs(a - b) - Math.PI);
  return turn < 0.02;
}

function withAnchor(model: PathModel, ref: AnchorRef, change: (anchor: Anchor) => Anchor | null): PathModel {
  return {
    subpaths: model.subpaths
      .map((sub, s) => (s !== ref.subpath ? sub : {
        ...sub,
        anchors: sub.anchors.flatMap((anchor, i) => {
          if (i !== ref.index) return [anchor];
          const changed = change(anchor);
          return changed ? [changed] : [];
        }),
      }))
      .filter((sub) => sub.anchors.length > 0),
  };
}

/**
 * Moves an anchor (with its handles) or one handle to `to`. Dragging a handle of a smooth anchor turns the other one
 * with it, mirrored, unless `breakMirror` (Alt), which makes the anchor a corner.
 */
export function moveAnchorPart(model: PathModel, ref: AnchorRef, to: Point, breakMirror = false): PathModel {
  return withAnchor(model, ref, (anchor) => {
    const centre = { x: anchor.x, y: anchor.y };
    if (ref.part === 'anchor') {
      const [dx, dy] = [to.x - anchor.x, to.y - anchor.y];
      return { ...anchor, x: to.x, y: to.y, in: shift(anchor.in, dx, dy), out: shift(anchor.out, dx, dy) };
    }
    const other = ref.part === 'in' ? 'out' : 'in';
    const mirrored = !breakMirror && isSmooth(anchor) ? { [other]: reflect(to, centre) } : {};
    return { ...anchor, [ref.part]: to, ...mirrored };
  });
}

/** Turns a corner into a smooth anchor (handles along its neighbours, a third of the way to each) or back into a corner. */
export function toggleSmooth(model: PathModel, ref: AnchorRef): PathModel {
  const sub = model.subpaths[ref.subpath];
  if (!sub) return model;
  const n = sub.anchors.length;
  const at = (i: number) => sub.anchors[(i + n) % n];
  const hasNeighbour = (i: number) => sub.closed || (i >= 0 && i < n);
  return withAnchor(model, ref, (anchor) => {
    if (anchor.in || anchor.out) return { x: anchor.x, y: anchor.y };
    const previous = hasNeighbour(ref.index - 1) ? at(ref.index - 1) : undefined;
    const next = hasNeighbour(ref.index + 1) ? at(ref.index + 1) : undefined;
    const from = previous ?? anchor;
    const to = next ?? anchor;
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length === 0) return anchor;
    const [ux, uy] = [(to.x - from.x) / length, (to.y - from.y) / length];
    const reach = (other: Anchor | undefined) => (other ? Math.hypot(other.x - anchor.x, other.y - anchor.y) / 3 : 0);
    const handle = (sign: number, other: Anchor | undefined) =>
      other ? { x: round3(anchor.x + sign * ux * reach(other)), y: round3(anchor.y + sign * uy * reach(other)) } : undefined;
    return { x: anchor.x, y: anchor.y, in: handle(-1, previous), out: handle(1, next) };
  });
}

/** Removes an anchor; a subpath left with none goes too. */
export function removeAnchor(model: PathModel, ref: AnchorRef): PathModel {
  return withAnchor(model, ref, () => null);
}

/** Moves an anchor or handle by a step (arrow keys). */
export function nudgeAnchorPart(model: PathModel, ref: AnchorRef, dx: number, dy: number): PathModel {
  const at = partPosition(model, ref);
  return at ? moveAnchorPart(model, ref, { x: round3(at.x + dx), y: round3(at.y + dy) }, true) : model;
}

/** What a screen reader hears for an anchor. */
export function anchorLabel(model: PathModel, ref: AnchorRef): string {
  const refs = anchorRefs(model);
  const position = refs.findIndex((r) => sameRef(r, ref)) + 1;
  const point = partPosition(model, ref);
  const what = ref.part === 'anchor' ? `Anchor ${position} of ${refs.length}` : `${ref.part === 'in' ? 'Incoming' : 'Outgoing'} handle of anchor ${position}`;
  return point ? `${what}, x ${round3(point.x)}, y ${round3(point.y)}` : what;
}

// =============================================================================
// Pen: a path drawn one anchor at a time
// =============================================================================

/** Adds an anchor at `point`: a corner. Dragging from it then pulls out its handles (`penDrag`). */
export function penAdd(anchors: readonly Anchor[], point: Point): Anchor[] {
  return [...anchors, { x: round3(point.x), y: round3(point.y) }];
}

/** Pulls the last anchor's outgoing handle to `point`, mirroring the incoming one: a smooth anchor. */
export function penDrag(anchors: readonly Anchor[], point: Point): Anchor[] {
  const last = anchors[anchors.length - 1];
  if (!last) return [...anchors];
  const out = { x: round3(point.x), y: round3(point.y) };
  const handles = out.x === last.x && out.y === last.y ? { x: last.x, y: last.y } : { ...last, out, in: reflect(out, last) };
  return [...anchors.slice(0, -1), handles];
}

/** Whether a click at `point` closes the path: on its first anchor (within `tolerance`), with something to close. */
export function penCloses(anchors: readonly Anchor[], point: Point, tolerance: number): boolean {
  const first = anchors[0];
  return first !== undefined && anchors.length >= 2 && distance(first, point) <= tolerance;
}

/** Where the next anchor goes: `point`, or with Shift on the nearest 45° from the last anchor. */
export function penPoint(anchors: readonly Anchor[], point: Point, shiftKey: boolean): Point {
  const last = anchors[anchors.length - 1];
  return shiftKey && last ? snapAngle(last, point) : point;
}

/** The path the pen drew, or `null` when it has fewer than two anchors. */
export function penShape(geometry: VectorGeometry, id: string, anchors: readonly Anchor[], closed: boolean): VectorShape | null {
  if (anchors.length < 2) return null;
  return { id, type: 'path', d: geometry.pathToD({ subpaths: [{ closed, anchors: [...anchors] }] }), ...STROKED };
}

// =============================================================================
// Gestures
// =============================================================================

/** What a press landed on in the overlay, which the DOM knows better than any hit test. */
export type OverlayTarget =
  | { kind: 'handle'; handle: Handle }
  | { kind: 'rotate' }
  | { kind: 'anchor'; ref: AnchorRef };

export type Gesture =
  | { kind: 'marquee'; start: Point; additive: boolean }
  | { kind: 'move'; start: Point; ids: string[] }
  | { kind: 'resize'; start: Point; ids: string[]; handle: Handle; box: Rect }
  | { kind: 'rotate'; start: Point; ids: string[]; centre: Point }
  | { kind: 'draw'; start: Point; tool: ShapeTool; id: string; sides: number }
  | { kind: 'anchor'; start: Point; shapeId: string; model: PathModel; ref: AnchorRef };

export interface ToolEnv {
  geometry: VectorGeometry;
  shapes: readonly VectorShape[];
  selection: readonly string[];
  /** viewBox units per screen pixel: hit tolerances and the click distance are in pixels. */
  unit: number;
  /** Snaps a moved box (the selection's bounds), or returns it as is. */
  snapBox(box: Rect, moving: readonly string[]): Rect;
  /** Snaps a point (an anchor, a corner being drawn), or returns it as is. */
  snapPoint(point: Point, moving: readonly string[]): Point;
}

/** The shapes to show while a gesture runs (the draft), the selection, and the marquee to draw. */
export interface Preview {
  shapes: VectorShape[];
  selection: string[];
  marquee: Rect | null;
  /** Whether releasing commits: something changed beyond a click. */
  changed: boolean;
  /** Ids of turned rects and ellipses that a stretch made into paths, to say so. */
  converted: string[];
}

/** How close to the pointer (in screen px) an outline counts as hit. */
export const HIT_TOLERANCE_PX = 4;

const selectedShapes = (env: ToolEnv, ids: readonly string[]) => env.shapes.filter((shape) => ids.includes(shape.id));

/** Puts `changed` shapes in place of their originals. */
function merged(env: ToolEnv, changed: readonly VectorShape[]): VectorShape[] {
  const byId = new Map(changed.map((shape) => [shape.id, shape]));
  return env.shapes.map((shape) => byId.get(shape.id) ?? shape);
}

/** The box around the selected shapes, or `null` when none has bounds. */
export function selectionBounds(env: Pick<ToolEnv, 'geometry' | 'shapes'>, ids: readonly string[]): Rect | null {
  const shapes = env.shapes.filter((shape) => ids.includes(shape.id));
  return shapes.length === 0 ? null : env.geometry.shapeBounds(shapes).union;
}

/** What a press with the select tool starts, or the selection it makes when it starts nothing. */
export function selectDown(env: ToolEnv, point: Point, target: OverlayTarget | null, mods: Modifiers): { gesture: Gesture | null; selection: string[] } {
  const selection = [...env.selection];
  const box = selectionBounds(env, selection);
  if (target?.kind === 'handle' && box) return { gesture: { kind: 'resize', start: point, ids: selection, handle: target.handle, box }, selection };
  if (target?.kind === 'rotate' && box) {
    return { gesture: { kind: 'rotate', start: point, ids: selection, centre: { x: box.x + box.width / 2, y: box.y + box.height / 2 } }, selection };
  }
  const hit = env.geometry.hitTestShapes(env.shapes, point.x, point.y, HIT_TOLERANCE_PX * env.unit);
  const id = hit ? env.shapes[hit.index]?.id : undefined;
  if (id === undefined) return { gesture: { kind: 'marquee', start: point, additive: mods.shift }, selection: mods.shift ? selection : [] };
  if (mods.shift) {
    const toggled = selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id];
    return { gesture: null, selection: toggled };
  }
  const next = selection.includes(id) ? selection : [id];
  return { gesture: { kind: 'move', start: point, ids: next }, selection: next };
}

/** The draft a gesture makes with the pointer at `point`. */
export function gesturePreview(env: ToolEnv, gesture: Gesture, point: Point, mods: Modifiers): Preview {
  const unchanged: Preview = { shapes: [...env.shapes], selection: [...env.selection], marquee: null, changed: false, converted: [] };
  const dragged = distance(gesture.start, point) >= CLICK_DISTANCE * env.unit;
  const snapping = !mods.mod;
  switch (gesture.kind) {
    case 'marquee': {
      const marquee = dragBox(gesture.start, point, { shift: false, alt: false, mod: false });
      const hits = env.geometry.shapesInRect(env.shapes, marquee).map((i) => env.shapes[i]!.id);
      const selection = gesture.additive ? [...new Set([...env.selection, ...hits])] : hits;
      return { ...unchanged, selection, marquee };
    }
    case 'move': {
      if (!dragged) return { ...unchanged, selection: gesture.ids };
      const delta = moveDelta(gesture.start, point, mods.shift);
      const box = selectionBounds(env, gesture.ids);
      const moved = box ? { ...box, x: box.x + delta.x, y: box.y + delta.y } : null;
      const snapped = moved && snapping ? env.snapBox(moved, gesture.ids) : moved;
      const dx = snapped && box ? snapped.x - box.x : delta.x;
      const dy = snapped && box ? snapped.y - box.y : delta.y;
      return transformed(env, gesture.ids, { type: 'translate', dx, dy });
    }
    case 'resize': {
      if (!dragged) return unchanged;
      // The press may be off the handle's centre: snap where the edge goes, then move the pointer by as much.
      const grip = handlePosition(gesture.box, gesture.handle);
      const edge = { x: grip.x + point.x - gesture.start.x, y: grip.y + point.y - gesture.start.y };
      const snapped = snapping ? env.snapPoint(edge, gesture.ids) : edge;
      const end = { x: gesture.start.x + snapped.x - grip.x, y: gesture.start.y + snapped.y - grip.y };
      return transformed(env, gesture.ids, resizeTransform(gesture.box, gesture.handle, gesture.start, end, mods));
    }
    case 'rotate': {
      const degrees = rotationAngle(gesture.centre, gesture.start, point, mods.shift);
      if (!dragged || degrees === 0) return unchanged;
      return transformed(env, gesture.ids, { type: 'rotate', degrees, origin: gesture.centre });
    }
    case 'draw': {
      const start = snapping ? env.snapPoint(gesture.start, []) : gesture.start;
      const end = snapping ? env.snapPoint(point, []) : point;
      const shape = dragged ? drawnShape(gesture.tool, gesture.id, start, end, mods, gesture.sides, env.unit) : null;
      return shape ? { shapes: [...env.shapes, shape], selection: [shape.id], marquee: null, changed: true, converted: [] } : unchanged;
    }
    case 'anchor': {
      if (!dragged) return unchanged;
      const at = partPosition(gesture.model, gesture.ref);
      if (!at) return unchanged;
      const target = { x: at.x + point.x - gesture.start.x, y: at.y + point.y - gesture.start.y };
      const to = snapping ? env.snapPoint(target, [gesture.shapeId]) : target;
      const model = moveAnchorPart(gesture.model, gesture.ref, { x: round3(to.x), y: round3(to.y) }, mods.alt);
      const shapes = env.shapes.map((shape) => (shape.id === gesture.shapeId ? { ...shape, d: env.geometry.pathToD(model) } : shape));
      return { shapes, selection: [gesture.shapeId], marquee: null, changed: true, converted: [] };
    }
  }
}

function transformed(env: ToolEnv, ids: readonly string[], transform: ShapeTransform): Preview {
  const result = env.geometry.transformShapes(selectedShapes(env, ids), transform);
  return { shapes: merged(env, result.shapes), selection: [...ids], marquee: null, changed: true, converted: result.converted };
}
