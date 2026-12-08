import type { SiteDocument, VectorShape } from '@portfolio-blog/schema-ts';

/** A box in px. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SolveOptions {
  /** Width of the page box in px. */
  width: number;
  /**
   * Width the breakpoints are matched against. Defaults to `width`. For a published page that
   * is the viewport; in the editor it is the preview frame, like the renderer's `container` mode.
   */
  viewportWidth?: number;
  /** Breakpoint name -> minimum width, merged over the defaults (the renderer's `breakpoints` option). */
  breakpoints?: Readonly<Record<string, number>>;
  /**
   * Content sizes for leaves without a rect (text, headings...), which the solver cannot measure.
   * The editor can read them from the rendered DOM. A leaf with no entry is laid out as 0x0 and
   * listed in {@link PageLayout.unmeasured}.
   */
  measured?: Readonly<Record<string, { width: number; height: number }>>;
}

/**
 * How a node was placed:
 * - `absolute`: by its rect, relative to its parent.
 * - `flow`: by its parent's flow rule.
 * - `static`: in normal block flow (no rect, parent not a flow container).
 */
export type Placement = 'absolute' | 'flow' | 'static';

export interface Frame extends Box {
  id: string;
  /** `null` for the page's direct children. */
  parentId: string | null;
  /** Offset from the parent's top-left corner (`x`/`y` are from the page's). */
  localX: number;
  localY: number;
  placement: Placement;
  /** The size depends on content the solver cannot see: a leaf without a rect. */
  contentSized: boolean;
}

/** Same shape and codes as the renderer's warnings, for the layout-related ones. */
export interface LayoutWarning {
  code: string;
  message: string;
  nodeId?: string;
}

export interface PageLayout {
  width: number;
  height: number;
  viewportWidth: number;
  /** Every laid-out node in document (and paint) order: a parent comes before its children. */
  frames: Frame[];
  warnings: LayoutWarning[];
  /** Content-sized leaves that had no entry in `measured`. */
  unmeasured: string[];
}

export interface Guide {
  /** `x`: a vertical line at x = `at`. `y`: a horizontal line at y = `at`. */
  axis: 'x' | 'y';
  at: number;
  /** Extent along the line, covering the moved box and everything it lines up with. */
  from: number;
  to: number;
}

export interface SnapResult {
  /** The moved box after snapping. */
  box: Box;
  dx: number;
  dy: number;
  guides: Guide[];
}

export interface SnapOptions {
  /** How far, in px, an edge or centre may be from a line and still snap to it. Default 6. */
  threshold?: number;
  /** What to snap to. Default: the node's parent (or the page) and its siblings. */
  targets?: readonly Box[];
}

/** A point in a vector node's viewBox units (shapes are drawn in them, not in px). */
export interface Point {
  x: number;
  y: number;
}

/**
 * A point of a path. Handles are absolute positions; a missing one sits on the anchor. The segment from `a` to
 * `b` is a cubic through `a.out` and `b.in`, or a line when both are missing.
 */
export interface Anchor extends Point {
  in?: Point;
  out?: Point;
}

export interface SubPath {
  /** A closed subpath has one more segment, from its last anchor back to its first. */
  closed: boolean;
  anchors: Anchor[];
}

/** Path data as the editor works on it. */
export interface PathModel {
  subpaths: SubPath[];
}

export interface NormalizedPath {
  /** Absolute `M`/`L`/`C`/`Z` data with at most three decimals, which the renderer always accepts. */
  d: string;
  model: PathModel;
}

export interface ShapeBounds {
  /** Per shape, in input order; `null` for a shape the renderer would skip. */
  shapes: (Box | null)[];
  /** Around every shape that has bounds, or `null` when none has. */
  union: Box | null;
}

export interface ShapeHit {
  /** Index of the shape in the input. */
  index: number;
  part: 'fill' | 'stroke';
  /** For a stroke hit on a path: the segment hit and where on it, ready for `VectorGeometry.splitSegment`. */
  subpath?: number;
  segment?: number;
  t?: number;
  /** The nearest point on the outline for a stroke hit, the tested point for a fill hit. */
  point: Point;
}

/** Clockwise angles, in y-down coordinates like SVG's `rotate()`; a negative scale flips. */
export type ShapeTransform =
  | { type: 'translate'; dx: number; dy: number }
  | { type: 'scale'; sx: number; sy: number; origin: Point }
  | { type: 'rotate'; degrees: number; origin: Point };

export interface ShapeTransformResult {
  /** The shapes, in input order. One the renderer would skip comes back unchanged. */
  shapes: VectorShape[];
  /** Ids of the turned rects and ellipses that a scale along one axis made into paths. */
  converted: string[];
}

export interface SplitResult extends NormalizedPath {
  /** Index of the new anchor in its subpath. */
  anchor: number;
}

export interface PointSnap {
  point: Point;
  dx: number;
  dy: number;
  guides: Guide[];
}

export type { SiteDocument, VectorShape };
