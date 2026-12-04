import { describe, expect, it } from 'vitest';
import { loadLayoutSolverSync } from './index.js';
import { snapBox, snapPoint } from './snap-point.js';

describe('snapPoint', () => {
  const solver = loadLayoutSolverSync();

  it('snaps a point to the nearest target point on each axis', () => {
    const result = snapPoint(solver, { x: 12, y: 3 }, [{ x: 10, y: 10 }, { x: 40, y: 0 }], 3);
    expect(result.point).toEqual({ x: 10, y: 0 });
    expect([result.dx, result.dy]).toEqual([-2, -3]);
    expect(result.guides.map((g) => [g.axis, g.at])).toEqual([['x', 10], ['y', 0]]);
    expect(snapPoint(solver, { x: 100, y: 100 }, [{ x: 0, y: 0 }], 3)).toMatchObject({ point: { x: 100, y: 100 }, guides: [] });
  });

  it('snaps a box without a page layout', () => {
    expect(snapBox(solver, { x: 2, y: 40, width: 10, height: 10 }, [{ x: 0, y: 0, width: 100, height: 20 }], 3).box).toEqual({ x: 0, y: 40, width: 10, height: 10 });
  });

  it('snaps to the edges and centre of a target box', () => {
    expect(snapPoint(solver, { x: 49, y: 22 }, [{ x: 0, y: 0, width: 100, height: 20 }], 3).point).toEqual({ x: 50, y: 20 });
  });
});
