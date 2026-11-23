/**
 * Small pure helpers behind the editor's state: undo history, ids, which properties the Content
 * panel can edit, the layer order, and a debounce for saving. Kept out of App.tsx so they can be
 * tested without a browser.
 */

import type { Node, SiteDocument } from '@portfolio-blog/document';

// =============================================================================
// Undo history
// =============================================================================

/** Documents before (`past`, oldest first) and after (`future`, next first) the current one. */
export interface History<T> {
  past: T[];
  future: T[];
  /** What the newest `past` entry was recorded for, so a run of keystrokes in one field is one step. */
  lastGroup: string | null;
  lastAt: number;
}

export const HISTORY_LIMIT = 100;
/** Edits to the same field closer together than this are undone together. */
export const GROUP_WINDOW_MS = 1000;

export function emptyHistory<T>(): History<T> {
  return { past: [], future: [], lastGroup: null, lastAt: 0 };
}

/**
 * Records that `previous` was replaced by a new value. An edit with the same `group` as the last
 * one, within the window, extends that step instead of adding one. Any new edit clears redo.
 */
export function record<T>(
  history: History<T>,
  previous: T,
  options: { group?: string; now?: number; limit?: number } = {},
): History<T> {
  const now = options.now ?? Date.now();
  const limit = options.limit ?? HISTORY_LIMIT;
  const group = options.group ?? null;
  const extends_ = group !== null && group === history.lastGroup && now - history.lastAt < GROUP_WINDOW_MS && history.past.length > 0;
  const past = extends_ ? history.past : [...history.past, previous].slice(-limit);
  return { past, future: [], lastGroup: group, lastAt: now };
}

/** Steps back: the value to show and the new history, or null when there is nothing to undo. */
export function undo<T>(history: History<T>, current: T): { value: T; history: History<T> } | null {
  const value = history.past[history.past.length - 1];
  if (value === undefined) return null;
  return {
    value,
    history: { past: history.past.slice(0, -1), future: [current, ...history.future], lastGroup: null, lastAt: 0 },
  };
}

/** Steps forward again after an undo, or null when there is nothing to redo. */
export function redo<T>(history: History<T>, current: T): { value: T; history: History<T> } | null {
  const value = history.future[0];
  if (value === undefined) return null;
  return {
    value,
    history: { past: [...history.past, current], future: history.future.slice(1), lastGroup: null, lastAt: 0 },
  };
}

// =============================================================================
// Ids
// =============================================================================

/** Whether `id` is already a page or a node id (they share one namespace as parent ids). */
export function idInUse(doc: SiteDocument, id: string): boolean {
  return Object.hasOwn(doc.pages, id) || Object.hasOwn(doc.nodes, id);
}

// =============================================================================
// Validation messages
// =============================================================================

/** A JSON pointer's segments as words: `/properties/level` → `properties › level`. */
function describePath(path: string): string {
  return path
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .join(' › ');
}

/**
 * The first validation issue as one short sentence, e.g. `level must be <= 6.`, with a count of
 * any others. Node and document paths are both accepted; the start of a node path is dropped.
 */
export function describeIssues(issues: readonly { path: string; message: string }[]): string {
  const first = issues[0];
  if (!first) return 'the change is not valid.';
  // Inside a node the useful part is the property name, not `/properties/`.
  const path = describePath(first.path.replace(/^\/nodes\/[^/]+/, '').replace(/^\/properties(?=\/)/, ''));
  const sentence = `${path ? `${path} ` : ''}${first.message}`.trim();
  const more = issues.length - 1;
  return `${sentence}${sentence.endsWith('.') ? '' : '.'}${more > 0 ? ` (${more} more ${more === 1 ? 'problem' : 'problems'})` : ''}`;
}

// =============================================================================
// Content panel
// =============================================================================

/**
 * The properties the Content panel can edit as text: strings and finite numbers. Arrays, objects
 * and booleans would be flattened to "[object Object]" or "true" by a text field and are left alone.
 */
export function editablePropertyKeys(properties: Record<string, unknown> | undefined): string[] {
  return Object.keys(properties ?? {}).filter((key) => {
    const value = properties![key];
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  });
}

/**
 * The value to store for `input` typed into property `key`: numbers stay numbers. Returns
 * `{ ok: false }` for text that is not a number where a number is expected.
 */
export function parsePropertyInput(current: unknown, input: string): { ok: true; value: unknown } | { ok: false } {
  if (typeof current !== 'number') return { ok: true, value: input };
  const parsed = Number(input);
  return input.trim() === '' || !Number.isFinite(parsed) ? { ok: false } : { ok: true, value: parsed };
}

// =============================================================================
// Layers
// =============================================================================

/** Every node under `rootId`, parents before children, siblings by `order`. One pass over the nodes. */
export function layerOrder(doc: SiteDocument, rootId: string): Node[] {
  const children = new Map<string, Node[]>();
  for (const node of Object.values(doc.nodes)) {
    if (node.parentId == null) continue;
    const list = children.get(node.parentId);
    if (list) list.push(node);
    else children.set(node.parentId, [node]);
  }
  for (const list of children.values()) list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const result: Node[] = [];
  const seen = new Set<string>();
  const stack = [...(children.get(rootId) ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    // A parent cycle in a hand-edited document must not loop forever.
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    result.push(node);
    const kids = children.get(node.id);
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return result;
}

/** Whether a document holds anything a user would mind losing. */
export function hasContent(doc: SiteDocument): boolean {
  const items = (doc.content?.posts.length ?? 0) + (doc.content?.projects.length ?? 0);
  return Object.keys(doc.nodes).length > 0 || Object.keys(doc.pages).length > 1 || items > 0;
}

// =============================================================================
// Debounce
// =============================================================================

export interface Debounced {
  /** Runs the action `ms` after the last call. */
  schedule(): void;
  /** Runs a scheduled action now, if one is waiting. */
  flush(): void;
  cancel(): void;
  pending(): boolean;
}

export function debounce(action: () => void, ms: number): Debounced {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    timer = null;
    action();
  };
  return {
    schedule() {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(run, ms);
    },
    flush() {
      if (timer === null) return;
      clearTimeout(timer);
      run();
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    pending: () => timer !== null,
  };
}
