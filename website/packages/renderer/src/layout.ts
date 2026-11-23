/**
 * Responsive geometry. A node's `layout` is a list of rects, one per breakpoint.
 * The renderer reads a rect as pixels relative to the parent's top-left corner,
 * so a node with a rect is absolutely positioned, and the parent grows to
 * contain its laid-out children. Mobile-first: a rect applies from its
 * breakpoint's minimum width upwards until another rect replaces it.
 *
 * Children of a flow container are the exception: they are laid out by its flow
 * rules instead (see flow.ts). The layout solver in crates/layout-solver computes the
 * same boxes from the same rules, so the editor knows where everything lands.
 */

import { formatNumber } from './css.js';
import type { RenderWarning } from './types.js';

export const DEFAULT_BREAKPOINTS: Readonly<Record<string, number>> = {
  base: 0,
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
};

export interface ResolvedRect {
  /** Minimum width in px at which this rect starts to apply (0 = always). */
  minWidth: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Validates and normalises breakpoint options into a lookup. Throws on a bad option (a programming error). */
export function buildBreakpoints(custom?: Readonly<Record<string, number>>): Map<string, number> {
  const map = new Map<string, number>(Object.entries(DEFAULT_BREAKPOINTS));
  for (const [name, width] of Object.entries(custom ?? {})) {
    if (!Number.isFinite(width) || width < 0) {
      throw new RangeError(`Breakpoint "${name}" must be a finite, non-negative width (got ${String(width)}).`);
    }
    map.set(name, width);
  }
  return map;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a node's `layout` into rects sorted by breakpoint. Invalid rects are skipped with a warning. */
export function resolveRects(
  layout: unknown,
  breakpoints: ReadonlyMap<string, number>,
  nodeId: string,
  warn: (warning: RenderWarning) => void,
): ResolvedRect[] {
  if (layout === undefined) return [];
  if (!Array.isArray(layout)) {
    warn({ code: 'invalid-layout', message: 'layout must be an array of rects.', nodeId });
    return [];
  }

  const byWidth = new Map<number, ResolvedRect>();
  for (const entry of layout as unknown[]) {
    if (!isRecord(entry)) {
      warn({ code: 'invalid-layout', message: 'A layout rect must be an object.', nodeId });
      continue;
    }
    const name = String(entry.breakpoint);
    const minWidth = breakpoints.get(name);
    if (minWidth === undefined) {
      warn({ code: 'unknown-breakpoint', message: `Unknown breakpoint "${name}"; its rect was skipped.`, nodeId });
      continue;
    }
    const { x, y, width, height } = entry;
    if (
      typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) ||
      width < 0 || height < 0
    ) {
      warn({ code: 'invalid-layout', message: `Rect for "${name}" needs finite x/y and non-negative width/height.`, nodeId });
      continue;
    }
    if (byWidth.has(minWidth)) {
      warn({ code: 'duplicate-breakpoint', message: `More than one rect applies at ${minWidth}px; the last one wins.`, nodeId });
    }
    byWidth.set(minWidth, { minWidth, x, y, width, height });
  }
  return [...byWidth.values()].sort((a, b) => a.minWidth - b.minWidth);
}

/**
 * CSS declarations that place a node at `rect` within its parent. A flow container grows to
 * fit its children, so for one the rect height is a minimum.
 */
export function rectDeclarations(rect: ResolvedRect, isFlowContainer = false): string[] {
  return [
    'position: absolute',
    `left: ${formatNumber(rect.x)}px`,
    `top: ${formatNumber(rect.y)}px`,
    `width: ${formatNumber(rect.width)}px`,
    isFlowContainer ? `min-height: ${formatNumber(rect.height)}px` : `height: ${formatNumber(rect.height)}px`,
  ];
}

/**
 * How tall a parent must be to contain its laid-out children, per breakpoint.
 * `children` is each laid-out child's sorted rects. At each width where any child
 * changes, a child counts with the latest rect at or below that width.
 */
export function containmentHeights(children: readonly (readonly ResolvedRect[])[]): Map<number, number> {
  const widths = [...new Set(children.flatMap((rects) => rects.map((rect) => rect.minWidth)))].sort((a, b) => a - b);
  const heights = new Map<number, number>();
  for (const width of widths) {
    let tallest = -Infinity;
    for (const rects of children) {
      let effective: ResolvedRect | undefined;
      for (const rect of rects) if (rect.minWidth <= width) effective = rect;
      if (effective) tallest = Math.max(tallest, effective.y + effective.height);
    }
    if (tallest > -Infinity) heights.set(width, Math.max(0, Math.ceil(tallest)));
  }
  return heights;
}
