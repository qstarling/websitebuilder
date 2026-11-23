/**
 * Flow containers. A node with `flow` rules lays its children out one after another
 * (CSS flexbox) instead of at their rects' x/y; a child's rect still sets its size.
 * Rules are mobile-first like rects, each replacing the previous one whole.
 *
 * The layout solver (crates/layout-solver) reads `flow` with the same rules and must
 * produce the same boxes the browser does for this CSS, so change the two together.
 */

import { formatNumber } from './css.js';
import type { ResolvedRect } from './layout.js';
import type { RenderWarning } from './types.js';

export type FlowDirection = 'row' | 'column';
export type FlowAlign = 'start' | 'center' | 'end' | 'stretch';
export type FlowJustify = 'start' | 'center' | 'end' | 'space-between';

export interface ResolvedFlow {
  /** Minimum width in px at which this rule starts to apply (0 = always). */
  minWidth: number;
  direction: FlowDirection;
  gap: number;
  padding: number;
  align: FlowAlign;
  justify: FlowJustify;
  wrap: boolean;
}

/** What a flow container uses below its first rule's breakpoint. */
export const DEFAULT_FLOW: Readonly<ResolvedFlow> = {
  minWidth: 0,
  direction: 'column',
  gap: 0,
  padding: 0,
  align: 'stretch',
  justify: 'start',
  wrap: false,
};

const DIRECTIONS: readonly string[] = ['row', 'column'];
const ALIGNS: readonly string[] = ['start', 'center', 'end', 'stretch'];
const JUSTIFIES: readonly string[] = ['start', 'center', 'end', 'space-between'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads one rule, or says what is wrong with it. Checks fields in the same order as the solver. */
function parseRule(entry: Record<string, unknown>, minWidth: number): ResolvedFlow | string {
  const { direction, align = DEFAULT_FLOW.align, justify = DEFAULT_FLOW.justify, wrap = DEFAULT_FLOW.wrap } = entry;
  const { gap = DEFAULT_FLOW.gap, padding = DEFAULT_FLOW.padding } = entry;
  const oneOf = (key: string, allowed: readonly string[]) => `${key} must be one of ${allowed.join(', ')}`;
  const isLength = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

  if (direction === undefined) return 'direction is required';
  if (typeof direction !== 'string' || !DIRECTIONS.includes(direction)) return oneOf('direction', DIRECTIONS);
  if (typeof align !== 'string' || !ALIGNS.includes(align)) return oneOf('align', ALIGNS);
  if (typeof justify !== 'string' || !JUSTIFIES.includes(justify)) return oneOf('justify', JUSTIFIES);
  if (typeof wrap !== 'boolean') return 'wrap must be true or false';
  if (!isLength(gap)) return 'gap must be a non-negative number';
  if (!isLength(padding)) return 'padding must be a non-negative number';
  return {
    minWidth,
    direction: direction as FlowDirection,
    gap,
    padding,
    align: align as FlowAlign,
    justify: justify as FlowJustify,
    wrap,
  };
}

/** Reads a node's `flow` into rules sorted by breakpoint. Invalid rules are skipped with a warning. */
export function resolveFlow(
  flow: unknown,
  breakpoints: ReadonlyMap<string, number>,
  nodeId: string,
  warn: (warning: RenderWarning) => void,
): ResolvedFlow[] {
  if (flow === undefined) return [];
  if (!Array.isArray(flow)) {
    warn({ code: 'invalid-flow', message: 'flow must be an array of rules.', nodeId });
    return [];
  }
  const byWidth = new Map<number, ResolvedFlow>();
  for (const entry of flow as unknown[]) {
    if (!isRecord(entry)) {
      warn({ code: 'invalid-flow', message: 'A flow rule must be an object.', nodeId });
      continue;
    }
    const name = String(entry.breakpoint);
    const minWidth = breakpoints.get(name);
    if (minWidth === undefined) {
      warn({ code: 'unknown-breakpoint', message: `Unknown breakpoint "${name}"; its flow rule was skipped.`, nodeId });
      continue;
    }
    const rule = parseRule(entry, minWidth);
    if (typeof rule === 'string') {
      warn({ code: 'invalid-flow', message: `Flow rule for "${name}" was skipped: ${rule}.`, nodeId });
      continue;
    }
    if (byWidth.has(minWidth)) {
      warn({ code: 'duplicate-breakpoint', message: `More than one flow rule applies at ${minWidth}px; the last one wins.`, nodeId });
    }
    byWidth.set(minWidth, rule);
  }
  return [...byWidth.values()].sort((a, b) => a.minWidth - b.minWidth);
}

const ALIGN_CSS: Record<FlowAlign, string> = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch' };
const JUSTIFY_CSS: Record<FlowJustify, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  'space-between': 'space-between',
};

/** CSS declarations that make a container lay out its children by `rule`. Always the full set, so a wider rule replaces a narrower one. */
export function flowDeclarations(rule: ResolvedFlow): string[] {
  return [
    'display: flex',
    `flex-direction: ${rule.direction}`,
    `flex-wrap: ${rule.wrap ? 'wrap' : 'nowrap'}`,
    `gap: ${formatNumber(rule.gap)}px`,
    `padding: ${formatNumber(rule.padding)}px`,
    `align-items: ${ALIGN_CSS[rule.align]}`,
    `justify-content: ${JUSTIFY_CSS[rule.justify]}`,
    // Wrapped lines pack at the start instead of spreading over a taller container.
    'align-content: flex-start',
  ];
}

/** CSS declarations that size a flow container's child to `rect`. Its x/y are not used: the flow places it. */
export function flowItemDeclarations(rect: ResolvedRect, isFlowContainer: boolean): string[] {
  return [
    'flex: none',
    `width: ${formatNumber(rect.width)}px`,
    // A flow container grows to fit its children, so its rect height is a minimum.
    isFlowContainer ? `min-height: ${formatNumber(rect.height)}px` : `height: ${formatNumber(rect.height)}px`,
  ];
}
