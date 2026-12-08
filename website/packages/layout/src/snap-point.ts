import type { LayoutSolver } from './solver.js';
import type { Box, PageLayout, Point, PointSnap, SnapResult } from './types.js';

/** `snap` only reads the layout to find default targets; these always pass their own. */
const NO_LAYOUT: PageLayout = { width: 0, height: 0, viewportWidth: 0, frames: [], warnings: [], unmeasured: [] };

const asBox = (target: Point | Box): Box =>
  'width' in target ? { x: target.x, y: target.y, width: target.width, height: target.height } : { x: target.x, y: target.y, width: 0, height: 0 };

/**
 * Snaps a dragged point (an anchor, a handle, a corner being drawn) to the nearest of `targets` within `threshold`
 * on each axis, and returns the guides to draw. A target point snaps it to its position; a target box to its
 * edges and centre. Points are zero-size boxes to the solver's own `snap`, so no snapping code is repeated.
 */
export function snapPoint(solver: LayoutSolver, point: Point, targets: readonly (Point | Box)[], threshold: number): PointSnap {
  const { box, dx, dy, guides } = solver.snap(NO_LAYOUT, '', asBox(point), { targets: targets.map(asBox), threshold });
  return { point: { x: box.x, y: box.y }, dx, dy, guides };
}

/** Snaps a moved box to the edges and centres of `targets`, like a dragged element, without a page layout. */
export function snapBox(solver: LayoutSolver, box: Box, targets: readonly (Point | Box)[], threshold: number): SnapResult {
  return solver.snap(NO_LAYOUT, '', asBox(box), { targets: targets.map(asBox), threshold });
}
