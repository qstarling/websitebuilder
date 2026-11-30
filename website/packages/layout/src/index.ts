/**
 * @packageDocumentation
 * The layout solver: where every node of a `SiteDocument` page lands at any width, computed
 * in Rust (crates/layout-solver) and run as WebAssembly. It follows the same rules the
 * renderer turns into CSS (per-breakpoint rects, containment, flow containers), so the editor
 * can position overlays, hit-test, and snap without reading the DOM, at widths it is not
 * showing.
 *
 * ```ts
 * const solver = await loadLayoutSolver();
 * const layout = solver.solve(doc, 'home', { width: 1024 });
 * const hit = solver.hitTest(layout, 120, 80);
 * ```
 */

export { LayoutSolver, LayoutSolverError, loadLayoutSolver, loadLayoutSolverSync, snapTargets } from './solver.js';
export { snapBox, snapPoint } from './snap-point.js';
export type { VectorGeometry } from './vector-geometry.js';
export type {
  Anchor,
  Box,
  Frame,
  Guide,
  LayoutWarning,
  NormalizedPath,
  PageLayout,
  PathModel,
  Placement,
  Point,
  PointSnap,
  ShapeBounds,
  ShapeHit,
  ShapeTransform,
  ShapeTransformResult,
  SnapOptions,
  SnapResult,
  SolveOptions,
  SplitResult,
  SubPath,
} from './types.js';
