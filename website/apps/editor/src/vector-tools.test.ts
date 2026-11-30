import { beforeAll, describe, expect, it } from 'vitest';
import type { VectorShape } from '@portfolio-blog/document';
import type { PathModel, VectorGeometry } from '@portfolio-blog/layout';
import { loadVectorGeometrySync } from '@portfolio-blog/layout/vector';
import {
  anchorLabel,
  anchorRefs,
  dragBox,
  drawnShape,
  gesturePreview,
  isSmooth,
  moveAnchorPart,
  nudgeAnchorPart,
  penAdd,
  penCloses,
  penDrag,
  penPoint,
  penShape,
  polygonPoints,
  removeAnchor,
  resizeTransform,
  rotationAngle,
  selectDown,
  toggleSmooth,
  type Modifiers,
  type ToolEnv,
} from './vector-tools';

let geometry: VectorGeometry;
beforeAll(() => {
  geometry = loadVectorGeometrySync();
});

const none: Modifiers = { shift: false, alt: false, mod: false };
const shift: Modifiers = { ...none, shift: true };
const alt: Modifiers = { ...none, alt: true };

const square: VectorShape = { id: 'sq', type: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#111' };
const far: VectorShape = { id: 'far', type: 'rect', x: 50, y: 50, width: 10, height: 10, fill: '#222' };

function env(extra: Partial<ToolEnv> = {}): ToolEnv {
  return {
    geometry,
    shapes: [square, far],
    selection: [],
    unit: 1,
    snapBox: (box) => box,
    snapPoint: (point) => point,
    ...extra,
  };
}

describe('drawing', () => {
  it('draws boxes from a corner, or from the centre with Alt, square with Shift', () => {
    expect(dragBox({ x: 10, y: 10 }, { x: 4, y: 16 }, none)).toEqual({ x: 4, y: 10, width: 6, height: 6 });
    expect(dragBox({ x: 10, y: 10 }, { x: 14, y: 12 }, alt)).toEqual({ x: 6, y: 8, width: 8, height: 4 });
    expect(dragBox({ x: 0, y: 0 }, { x: 4, y: 10 }, shift)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
  });

  it('makes each kind of shape, and nothing from a click', () => {
    expect(drawnShape('rect', 'r', { x: 1, y: 2 }, { x: 11, y: 7 }, none)).toMatchObject({ type: 'rect', x: 1, y: 2, width: 10, height: 5 });
    expect(drawnShape('ellipse', 'e', { x: 0, y: 0 }, { x: 10, y: 4 }, none)).toMatchObject({ type: 'ellipse', cx: 5, cy: 2, rx: 5, ry: 2 });
    expect(drawnShape('line', 'l', { x: 0, y: 0 }, { x: 10, y: 1 }, shift)).toMatchObject({ type: 'line', points: [[0, 0], [10.05, 0]] });
    expect(drawnShape('line', 'l', { x: 5, y: 5 }, { x: 10, y: 5 }, alt)).toMatchObject({ points: [[0, 5], [10, 5]] });
    expect(drawnShape('polygon', 'p', { x: 0, y: 0 }, { x: 10, y: 10 }, none, 4)).toMatchObject({ points: [[5, 0], [10, 5], [5, 10], [0, 5]] });
    expect(drawnShape('rect', 'r', { x: 0, y: 0 }, { x: 0.1, y: 0.1 }, none)).toBeNull();
    expect(polygonPoints({ x: 0, y: 0, width: 2, height: 2 }, 99)).toHaveLength(24);
    expect(polygonPoints({ x: 0, y: 0, width: 2, height: 2 }, 1)).toHaveLength(3);
  });

  it('draws the shape a drag makes, snapping its corners unless Ctrl/Cmd is held', () => {
    const snapped = env({ snapPoint: (p) => ({ x: Math.round(p.x / 5) * 5, y: Math.round(p.y / 5) * 5 }) });
    const gesture = { kind: 'draw' as const, start: { x: 21, y: 21 }, tool: 'rect' as const, id: 'new', sides: 6 };
    const preview = gesturePreview(snapped, gesture, { x: 39, y: 31 }, none);
    expect(preview.changed).toBe(true);
    expect(preview.selection).toEqual(['new']);
    expect(preview.shapes.at(-1)).toMatchObject({ id: 'new', x: 20, y: 20, width: 20, height: 10 });
    const free = gesturePreview(snapped, gesture, { x: 39, y: 31 }, { ...none, mod: true });
    expect(free.shapes.at(-1)).toMatchObject({ x: 21, y: 21, width: 18, height: 10 });
    expect(gesturePreview(snapped, gesture, { x: 22, y: 21 }, none).changed).toBe(false);
  });
});

describe('the select tool', () => {
  it('selects what it presses, toggles with Shift, and starts a marquee on empty space', () => {
    expect(selectDown(env(), { x: 5, y: 5 }, null, none)).toMatchObject({ selection: ['sq'], gesture: { kind: 'move', ids: ['sq'] } });
    expect(selectDown(env({ selection: ['sq'] }), { x: 55, y: 55 }, null, shift)).toEqual({ gesture: null, selection: ['sq', 'far'] });
    expect(selectDown(env({ selection: ['sq', 'far'] }), { x: 55, y: 55 }, null, shift).selection).toEqual(['sq']);
    expect(selectDown(env({ selection: ['sq'] }), { x: 30, y: 30 }, null, none)).toMatchObject({ selection: [], gesture: { kind: 'marquee' } });
    expect(selectDown(env({ selection: ['sq'] }), { x: 10, y: 10 }, { kind: 'handle', handle: 'se' }, none).gesture).toMatchObject({
      kind: 'resize', handle: 'se', box: { x: 0, y: 0, width: 10, height: 10 },
    });
  });

  it('selects what a marquee touches', () => {
    const preview = gesturePreview(env(), { kind: 'marquee', start: { x: -5, y: -5 }, additive: false }, { x: 52, y: 52 }, none);
    expect(preview.selection).toEqual(['sq', 'far']);
    expect(preview.marquee).toEqual({ x: -5, y: -5, width: 57, height: 57 });
  });

  it('moves the selection, snapped, along one axis with Shift', () => {
    const gesture = { kind: 'move' as const, start: { x: 5, y: 5 }, ids: ['sq'] };
    expect(gesturePreview(env(), gesture, { x: 15, y: 7 }, shift).shapes[0]).toMatchObject({ x: 10, y: 0 });
    const snapping = env({ snapBox: (box) => ({ ...box, x: 50 }) });
    expect(gesturePreview(snapping, gesture, { x: 52, y: 5 }, none).shapes[0]).toMatchObject({ x: 50, y: 0 });
    expect(gesturePreview(env(), gesture, { x: 6, y: 5 }, none).changed).toBe(false);
  });

  it('resizes from the opposite handle, the centre with Alt, keeping proportions with Shift', () => {
    const box = { x: 0, y: 0, width: 10, height: 10 };
    expect(resizeTransform(box, 'se', { x: 10, y: 10 }, { x: 20, y: 15 }, none)).toEqual({ type: 'scale', sx: 2, sy: 1.5, origin: { x: 0, y: 0 } });
    expect(resizeTransform(box, 'e', { x: 10, y: 5 }, { x: 15, y: 9 }, alt)).toEqual({ type: 'scale', sx: 2, sy: 1, origin: { x: 5, y: 5 } });
    expect(resizeTransform(box, 'se', { x: 10, y: 10 }, { x: 20, y: 15 }, shift)).toMatchObject({ sx: 2, sy: 2 });
    // Through the opposite edge it flips; never to nothing.
    expect(resizeTransform(box, 'e', { x: 10, y: 5 }, { x: -10, y: 5 }, none)).toMatchObject({ sx: -1 });
    expect(resizeTransform(box, 'e', { x: 10, y: 5 }, { x: 0, y: 5 }, none)).toMatchObject({ sx: 0.001 });
    const preview = gesturePreview(env(), { kind: 'resize', start: { x: 10, y: 10 }, ids: ['sq'], handle: 'se', box }, { x: 20, y: 20 }, none);
    expect(preview.shapes[0]).toMatchObject({ x: 0, y: 0, width: 20, height: 20 });
  });

  it('rotates about the selection centre, in 15° steps with Shift', () => {
    const centre = { x: 5, y: 5 };
    expect(rotationAngle(centre, { x: 10, y: 5 }, { x: 5, y: 10 }, false)).toBeCloseTo(90);
    expect(rotationAngle(centre, { x: 10, y: 5 }, { x: 9, y: 8 }, true)).toBe(30);
    const preview = gesturePreview(env(), { kind: 'rotate', start: { x: 10, y: 5 }, ids: ['sq'], centre }, { x: 5, y: 10 }, shift);
    expect(preview.shapes[0]).toMatchObject({ type: 'rect', rotation: 90 });
  });
});

describe('editing points', () => {
  const model = (): PathModel => geometry.normalizePath('M0 0 C0 10 10 10 10 0 L20 0').model;

  it('moves an anchor with its handles, and a handle mirrored unless Alt', () => {
    const smooth: PathModel = { subpaths: [{ closed: false, anchors: [{ x: 0, y: 0 }, { x: 10, y: 0, in: { x: 5, y: 0 }, out: { x: 15, y: 0 } }, { x: 20, y: 0 }] }] };
    expect(isSmooth(smooth.subpaths[0]!.anchors[1]!)).toBe(true);
    const moved = moveAnchorPart(smooth, { subpath: 0, index: 1, part: 'anchor' }, { x: 10, y: 5 });
    expect(moved.subpaths[0]!.anchors[1]).toEqual({ x: 10, y: 5, in: { x: 5, y: 5 }, out: { x: 15, y: 5 } });
    const turned = moveAnchorPart(smooth, { subpath: 0, index: 1, part: 'out' }, { x: 10, y: 5 });
    expect(turned.subpaths[0]!.anchors[1]!.in).toEqual({ x: 10, y: -5 });
    const broken = moveAnchorPart(smooth, { subpath: 0, index: 1, part: 'out' }, { x: 10, y: 5 }, true);
    expect(broken.subpaths[0]!.anchors[1]!.in).toEqual({ x: 5, y: 0 });
  });

  it('toggles smooth and corner, removes and nudges anchors', () => {
    const corner = toggleSmooth(model(), { subpath: 0, index: 0, part: 'anchor' });
    expect(corner.subpaths[0]!.anchors[0]).toEqual({ x: 0, y: 0 });
    const lines: PathModel = { subpaths: [{ closed: false, anchors: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 9 }] }] };
    const smooth = toggleSmooth(lines, { subpath: 0, index: 1, part: 'anchor' }).subpaths[0]!.anchors[1]!;
    expect(isSmooth(smooth)).toBe(true);
    expect(removeAnchor(lines, { subpath: 0, index: 1, part: 'anchor' }).subpaths[0]!.anchors).toHaveLength(2);
    const single: PathModel = { subpaths: [{ closed: false, anchors: [{ x: 0, y: 0 }] }] };
    expect(removeAnchor(single, { subpath: 0, index: 0, part: 'anchor' }).subpaths).toEqual([]);
    expect(nudgeAnchorPart(lines, { subpath: 0, index: 2, part: 'anchor' }, 0, 10).subpaths[0]!.anchors[2]).toEqual({ x: 10, y: 19 });
  });

  it('lists anchors for Tab and names them for screen readers', () => {
    const refs = anchorRefs(model());
    expect(refs).toHaveLength(3);
    expect(anchorLabel(model(), refs[2]!)).toBe('Anchor 3 of 3, x 20, y 0');
    expect(anchorLabel(model(), { ...refs[0]!, part: 'out' })).toBe('Outgoing handle of anchor 1, x 0, y 10');
  });

  it('drags an anchor through the geometry, snapped', () => {
    const path: VectorShape = { id: 'p', type: 'path', d: 'M0 0 L10 0' };
    const snapping = env({ shapes: [path], snapPoint: (p) => ({ x: Math.round(p.x), y: Math.round(p.y) }) });
    const gesture = { kind: 'anchor' as const, start: { x: 10, y: 0 }, shapeId: 'p', model: geometry.normalizePath(path.d!).model, ref: { subpath: 0, index: 1, part: 'anchor' as const } };
    expect(gesturePreview(snapping, gesture, { x: 14.6, y: 7.2 }, none).shapes[0]!.d).toBe('M0 0 L15 7');
  });
});

describe('the pen', () => {
  it('adds corners and smooth anchors, closes on the first anchor, and snaps to 45° with Shift', () => {
    let anchors = penAdd([], { x: 0, y: 0 });
    anchors = penAdd(anchors, { x: 10, y: 0 });
    anchors = penDrag(anchors, { x: 15, y: 5 });
    expect(anchors[1]).toEqual({ x: 10, y: 0, out: { x: 15, y: 5 }, in: { x: 5, y: -5 } });
    anchors = penAdd(anchors, { x: 10, y: 10 });
    expect(penCloses(anchors, { x: 1, y: 1 }, 2)).toBe(true);
    expect(penCloses(anchors.slice(0, 1), { x: 0, y: 0 }, 2)).toBe(false);
    const level = penPoint(anchors, { x: 20, y: 11 }, true);
    expect(level.y).toBeCloseTo(10);
    expect(level.x).toBeCloseTo(10 + Math.hypot(10, 1));
    expect(penShape(geometry, 'p', anchors, true)).toMatchObject({ type: 'path', d: 'M0 0 C0 0 5 -5 10 0 C15 5 10 10 10 10 Z', fill: 'none' });
    expect(penShape(geometry, 'p', anchors.slice(0, 1), false)).toBeNull();
  });
});
