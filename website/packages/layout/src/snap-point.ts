import type { LayoutSolver } from './solver.js';
import type { PageLayout, Point, PointSnap } from './types.js';

/** `snap` only reads the layout to find default targets; {@link snapPoint} always passes its own. */
const NO_LAYOUT: PageLayout = { width: 0, height: 0, viewportWidth: 0, frames: [], warnings: [], unmeasured: [] };

/**
 * Snaps a dragged point (an anchor or handle) to the nearest of `targets` within `threshold` on each axis, and
 * returns the guides to draw. Points are zero-size boxes to the solver's `snap`, so no snapping code is repeated.
 */
export function snapPoint(solver: LayoutSolver, point: Point, targets: readonly Point[], threshold: number): PointSnap {
  const dot = ({ x, y }: Point) => ({ x, y, width: 0, height: 0 });
  const { box, dx, dy, guides } = solver.snap(NO_LAYOUT, '', dot(point), { targets: targets.map(dot), threshold });
  return { point: { x: box.x, y: box.y }, dx, dy, guides };
}
