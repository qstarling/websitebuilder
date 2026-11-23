import type { SiteDocument } from '@portfolio-blog/schema-ts';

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

export type { SiteDocument };
