import { describe, expect, it } from 'vitest';
import { loadLayoutSolverSync, snapPoint } from './index.js';

describe('snapPoint', () => {
  const solver = loadLayoutSolverSync();

  it('snaps a point to the nearest target point on each axis', () => {
    const result = snapPoint(solver, { x: 12, y: 3 }, [{ x: 10, y: 10 }, { x: 40, y: 0 }], 3);
    expect(result.point).toEqual({ x: 10, y: 0 });
    expect([result.dx, result.dy]).toEqual([-2, -3]);
    expect(result.guides.map((g) => [g.axis, g.at])).toEqual([['x', 10], ['y', 0]]);
    expect(snapPoint(solver, { x: 100, y: 100 }, [{ x: 0, y: 0 }], 3)).toMatchObject({ point: { x: 100, y: 100 }, guides: [] });
  });
});
