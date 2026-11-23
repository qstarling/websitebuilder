/**
 * Edits to a node's layout (its per-breakpoint rects and flow rules) as pure document
 * transforms. An edit made while previewing at some width lands on the breakpoint in
 * effect at that width, so changing the tablet layout leaves the mobile one alone.
 */

import type { Node, SiteDocument } from '@portfolio-blog/document';
import { DEFAULT_BREAKPOINTS } from '@portfolio-blog/renderer';

/** Types that hold no children, so flow does not apply to them (the renderer's list). */
export const LEAF_TYPES: ReadonlySet<string> = new Set(['text', 'heading', 'image', 'button', 'vector', 'model3d']);

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type LayoutRect = Rect & { breakpoint: string };

export type FlowRule = NonNullable<Node['flow']>[number];

export interface Breakpoint {
  name: string;
  minWidth: number;
}

/** The breakpoints, narrowest first. */
export function breakpointList(breakpoints: Readonly<Record<string, number>> = DEFAULT_BREAKPOINTS): Breakpoint[] {
  return Object.entries(breakpoints)
    .map(([name, minWidth]) => ({ name, minWidth }))
    .sort((a, b) => a.minWidth - b.minWidth);
}

/** The widest breakpoint that applies at `width`: where an edit made at that width is saved. */
export function activeBreakpoint(width: number, breakpoints = breakpointList()): Breakpoint {
  let active = breakpoints[0] ?? { name: 'base', minWidth: 0 };
  for (const breakpoint of breakpoints) if (breakpoint.minWidth <= width) active = breakpoint;
  return active;
}

function minWidthOf(name: string, breakpoints: Breakpoint[]): number | undefined {
  return breakpoints.find((b) => b.name === name)?.minWidth;
}

/** The entry of `items` in effect at `width`, by the same mobile-first rule as the renderer. */
function inEffect<T extends { breakpoint: string }>(items: readonly T[] | undefined, width: number, breakpoints: Breakpoint[]): T | undefined {
  let best: T | undefined;
  let bestWidth = -Infinity;
  for (const item of items ?? []) {
    const min = minWidthOf(item.breakpoint, breakpoints);
    // `>=` so that, like the renderer, the last of two entries at one breakpoint wins.
    if (min !== undefined && min <= width && min >= bestWidth) {
      best = item;
      bestWidth = min;
    }
  }
  return best;
}

export function rectAt(node: Node, width: number, breakpoints = breakpointList()): LayoutRect | undefined {
  return inEffect(node.layout, width, breakpoints);
}

export function flowAt(node: Node, width: number, breakpoints = breakpointList()): FlowRule | undefined {
  return inEffect(node.flow, width, breakpoints);
}

function updateNode(doc: SiteDocument, id: string, change: (node: Node) => Node): SiteDocument {
  const node = doc.nodes[id];
  if (!node) return doc;
  return { ...doc, nodes: { ...doc.nodes, [id]: change(node) } };
}

/** Whole pixels, and never a negative size. */
function tidyRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  };
}

/** Sets the node's rect at `breakpoint`, replacing any rect already there. */
export function setRect(doc: SiteDocument, id: string, breakpoint: string, rect: Rect): SiteDocument {
  return updateNode(doc, id, (node) => {
    const others = (node.layout ?? []).filter((r) => r.breakpoint !== breakpoint);
    return { ...node, layout: [...others, { breakpoint, ...tidyRect(rect) }] };
  });
}

/** Changes some fields of the rect in effect at `width`, saving the result at the active breakpoint. */
export function patchRect(doc: SiteDocument, id: string, width: number, patch: Partial<Rect>, breakpoints = breakpointList()): SiteDocument {
  const node = doc.nodes[id];
  const current = node && rectAt(node, width, breakpoints);
  if (!current) return doc;
  const { breakpoint: _ignored, ...rect } = current;
  return setRect(doc, id, activeBreakpoint(width, breakpoints).name, { ...rect, ...patch });
}

/** Removes every rect, so the node goes back to normal flow. */
export function clearRects(doc: SiteDocument, id: string): SiteDocument {
  return updateNode(doc, id, ({ layout: _layout, ...rest }) => rest);
}

/** Turns flow on (a column from the base breakpoint up) or off (every rule removed). */
export function setFlowEnabled(doc: SiteDocument, id: string, enabled: boolean, breakpoints = breakpointList()): SiteDocument {
  return updateNode(doc, id, (node) => {
    const { flow: _flow, ...rest } = node;
    if (!enabled) return rest;
    return { ...rest, flow: [{ breakpoint: breakpoints[0]?.name ?? 'base', direction: 'column', gap: 16 }] };
  });
}

/** Changes some fields of the flow rule in effect at `width`, saving the result at the active breakpoint. */
export function patchFlow(doc: SiteDocument, id: string, width: number, patch: Partial<Omit<FlowRule, 'breakpoint'>>, breakpoints = breakpointList()): SiteDocument {
  const node = doc.nodes[id];
  if (!node) return doc;
  const current = flowAt(node, width, breakpoints) ?? { breakpoint: '', direction: 'column' as const };
  const breakpoint = activeBreakpoint(width, breakpoints).name;
  const rule: FlowRule = { ...current, ...patch, breakpoint };
  return updateNode(doc, id, (n) => ({ ...n, flow: [...(n.flow ?? []).filter((r) => r.breakpoint !== breakpoint), rule] }));
}
