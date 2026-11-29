import type { VectorShape } from '@portfolio-blog/schema-ts';
import { beforeAll, describe, expect, it } from 'vitest';
import { LayoutSolverError } from './index.js';
import { loadVectorGeometrySync, type VectorGeometry } from './vector-geometry.js';

let geometry: VectorGeometry;
beforeAll(() => {
  geometry = loadVectorGeometrySync();
});

const square: VectorShape = { id: 'sq', type: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#111' };
const stroke: VectorShape = { id: 'ln', type: 'path', d: 'M20 0 L30 0', fill: 'none', stroke: '#000', strokeWidth: 2 };

describe('paths', () => {
  it('normalizes path data and turns the model back into the same data', () => {
    const { d, model } = geometry.normalizePath('m0 0 h10 q5 5 0 10 z');
    expect(d).toBe('M0 0 L10 0 C13.333 3.333 13.333 6.667 10 10 Z');
    expect(model.subpaths).toHaveLength(1);
    const corner = model.subpaths[0]!.anchors[1]!;
    expect([corner.x, corner.y, corner.in]).toEqual([10, 0, undefined]);
    expect(corner.out?.x).toBeCloseTo(40 / 3);
    expect(corner.out?.y).toBeCloseTo(10 / 3);
    expect(geometry.pathToD(model)).toBe(d);
  });

  it('throws on malformed data and models', () => {
    expect(() => geometry.normalizePath('M0 0 L')).toThrow(LayoutSolverError);
    expect(() => geometry.pathToD({ subpaths: [{ closed: false, anchors: [{ x: 1e12, y: 0 }] }] })).toThrow(LayoutSolverError);
  });

  it('splits a segment where it was hit', () => {
    const hit = geometry.hitTestShapes([stroke], 25, 1, 1)!;
    expect(hit).toMatchObject({ index: 0, part: 'stroke', subpath: 0, segment: 0, point: { x: 25, y: 0 } });
    const split = geometry.splitSegment(stroke.d!, hit.subpath!, hit.segment!, hit.t!);
    expect(split).toMatchObject({ d: 'M20 0 L25 0 L30 0', anchor: 1 });
    expect(split.model.subpaths[0]!.anchors).toHaveLength(3);
    expect(() => geometry.splitSegment(stroke.d!, 0, 5, 0.5)).toThrow(LayoutSolverError);
  });
});

describe('shapes', () => {
  it('measures, hit tests and marquee-selects shapes', () => {
    expect(geometry.shapeBounds([square, { id: 'x', type: 'line', points: [[0, 0]] }, stroke])).toEqual({
      shapes: [{ x: 0, y: 0, width: 10, height: 10 }, null, { x: 20, y: 0, width: 10, height: 0 }],
      union: { x: 0, y: 0, width: 30, height: 10 },
    });
    expect(geometry.hitTestShapes([square, stroke], 5, 5)).toEqual({ index: 0, part: 'fill', point: { x: 5, y: 5 } });
    expect(geometry.hitTestShapes([square, stroke], 50, 50, 2)).toBeNull();
    expect(geometry.shapesInRect([square, stroke], { x: 8, y: -1, width: 15, height: 2 })).toEqual([0, 1]);
  });

  it('transforms shapes, converting a turned rect scaled along one axis', () => {
    const moved = geometry.transformShapes([square, stroke], { type: 'translate', dx: 1, dy: 2 });
    expect(moved.shapes).toEqual([{ ...square, x: 1, y: 2 }, { ...stroke, d: 'M21 2 L31 2' }]);
    const turned = geometry.transformShapes([{ ...square, rotation: 45 }], { type: 'rotate', degrees: 45, origin: { x: 5, y: 5 } });
    expect(turned.shapes[0]).toMatchObject({ type: 'rect', rotation: 90, x: 0, y: 0 });
    const squashed = geometry.transformShapes(turned.shapes.map((s) => ({ ...s, rotation: 30 })), {
      type: 'scale', sx: 2, sy: 1, origin: { x: 0, y: 0 },
    });
    expect(squashed.converted).toEqual(['sq']);
    expect(squashed.shapes[0]).toMatchObject({ id: 'sq', type: 'path', fill: '#111' });
    expect(() => geometry.transformShapes([square], { type: 'scale', sx: 0, sy: 1, origin: { x: 0, y: 0 } })).toThrow(LayoutSolverError);
  });

  it('turns any shape into a path', () => {
    expect(geometry.shapeToPath(square)).toEqual({ id: 'sq', type: 'path', d: 'M0 0 L10 0 L10 10 L0 10 Z', fill: '#111' });
    expect(() => geometry.shapeToPath({ id: 'x', type: 'polygon', points: [] })).toThrow(LayoutSolverError);
  });
});
