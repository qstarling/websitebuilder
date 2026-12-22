/**
 * Edits to where nodes sit in the tree, as pure document transforms: inserting at a position,
 * moving among siblings, duplicating a subtree, and working out where a new element should go.
 */

import { createUniqueId, type Node, type NodeAnimation, type SiteDocument } from '@portfolio-blog/document';
import { LEAF_TYPES } from '@portfolio-blog/renderer';
import { idInUse } from './editor-state';

const orderOf = (node: Node) => (typeof node.order === 'number' && Number.isFinite(node.order) ? node.order : Number.MAX_SAFE_INTEGER);

/** The children of `parentId` in the order the renderer draws them: by `order`, then id. */
export function childrenOf(doc: SiteDocument, parentId: string): Node[] {
  return Object.values(doc.nodes)
    .filter((node) => node.parentId === parentId)
    .sort((a, b) => orderOf(a) - orderOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Gives `ordered` the orders 0, 1, 2... leaving nodes whose order is already right untouched. */
function withOrders(nodes: SiteDocument['nodes'], ordered: readonly Node[]): SiteDocument['nodes'] {
  const next = { ...nodes };
  ordered.forEach((node, index) => {
    if (next[node.id]?.order !== index) next[node.id] = { ...next[node.id]!, order: index };
  });
  return next;
}

/** Puts `node` under `parentId` at `index` among its siblings (the end by default). */
export function insertChild(doc: SiteDocument, parentId: string, node: Node, index?: number): SiteDocument {
  const siblings = childrenOf(doc, parentId).filter((sibling) => sibling.id !== node.id);
  const at = index === undefined ? siblings.length : Math.max(0, Math.min(index, siblings.length));
  const placed = { ...node, parentId };
  siblings.splice(at, 0, placed);
  return { ...doc, nodes: withOrders({ ...doc.nodes, [node.id]: placed }, siblings) };
}

/** Moves a node `delta` places among its siblings. Null when it is already at that end. */
export function moveAmongSiblings(doc: SiteDocument, id: string, delta: number): SiteDocument | null {
  const node = doc.nodes[id];
  if (!node || typeof node.parentId !== 'string') return null;
  const siblings = childrenOf(doc, node.parentId);
  const from = siblings.findIndex((sibling) => sibling.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= siblings.length) return null;
  siblings.splice(from, 1);
  siblings.splice(to, 0, node);
  return { ...doc, nodes: withOrders(doc.nodes, siblings) };
}

/** Where a node is among its siblings, or -1. */
export function siblingIndex(doc: SiteDocument, id: string): { index: number; count: number } {
  const node = doc.nodes[id];
  if (!node || typeof node.parentId !== 'string') return { index: -1, count: 0 };
  const siblings = childrenOf(doc, node.parentId);
  return { index: siblings.findIndex((sibling) => sibling.id === id), count: siblings.length };
}

/** `root` and everything under it, parents first. Stops at a cycle. */
export function subtree(doc: SiteDocument, rootId: string): Node[] {
  const root = doc.nodes[rootId];
  if (!root) return [];
  const result: Node[] = [root];
  const seen = new Set([rootId]);
  for (let i = 0; i < result.length; i++) {
    for (const child of childrenOf(doc, result[i]!.id)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push(child);
    }
  }
  return result;
}

/** Why a subtree {@link holdsLockedBlock} is not copied, to end a refusal such as "Not duplicated: it contains...". */
export const LOCKED_COPY = 'a locked block, which cannot be copied yet.';

/**
 * Whether `rootId` or a node under it is a locked block. Its content is encrypted under a key bound
 * to its id, so a copy with a fresh id could never be opened; until the editor can re-encrypt a
 * copy, such a subtree is not copied at all.
 */
export function holdsLockedBlock(doc: SiteDocument, rootId: string): boolean {
  return subtree(doc, rootId).some((node) => node.type === 'locked');
}

/**
 * Copies of `rootId` and its descendants with fresh ids (children keep their order and point at
 * the copied parents). The copied root keeps its old `parentId`; the caller places it. Throws for a
 * subtree that {@link holdsLockedBlock}: callers check it first.
 */
export function cloneSubtree(doc: SiteDocument, rootId: string): { nodes: Node[]; rootId: string } {
  if (holdsLockedBlock(doc, rootId)) throw new Error(LOCKED_COPY);
  const originals = subtree(doc, rootId);
  const fresh = new Set<string>();
  const ids = new Map<string, string>();
  for (const node of originals) {
    const id = createUniqueId(node.type, (candidate) => idInUse(doc, candidate) || fresh.has(candidate));
    fresh.add(id);
    ids.set(node.id, id);
  }
  // Structured clone, so the copy shares no arrays or objects (rects, style) with the original.
  const nodes = originals.map((node) => ({
    ...structuredClone(node),
    id: ids.get(node.id)!,
    parentId: node.id === rootId ? node.parentId : ids.get(node.parentId as string) ?? node.parentId,
    ...(node.animations ? { animations: node.animations.map((play) => withCopiedSource(play, ids)) } : {}),
  }));
  return { nodes, rootId: ids.get(rootId)! };
}

/** A play started by a node inside the copied subtree is started by that node's copy; one started outside, unchanged. */
function withCopiedSource(play: NodeAnimation, ids: ReadonlyMap<string, string>): NodeAnimation {
  const source = play.triggerNodeId === undefined ? undefined : ids.get(play.triggerNodeId);
  return source === undefined ? structuredClone(play) : { ...structuredClone(play), triggerNodeId: source };
}

/** Adds `nodes` (as from `cloneSubtree`) to the document as they are. */
export function withNodes(doc: SiteDocument, nodes: readonly Node[]): SiteDocument {
  const next = { ...doc.nodes };
  for (const node of nodes) next[node.id] = node;
  return { ...doc, nodes: next };
}

/** A copy of a node and everything in it, placed right after the original. Null when it {@link holdsLockedBlock}. */
export function duplicateNode(doc: SiteDocument, id: string): { document: SiteDocument; id: string } | null {
  const node = doc.nodes[id];
  if (!node || typeof node.parentId !== 'string' || holdsLockedBlock(doc, id)) return null;
  const copy = cloneSubtree(doc, id);
  const withCopy = withNodes(doc, copy.nodes);
  const { index } = siblingIndex(doc, id);
  return { document: insertChild(withCopy, node.parentId, withCopy.nodes[copy.rootId]!, index + 1), id: copy.rootId };
}

/**
 * Where a new element goes: inside the selected element when it can hold children, right after it
 * when it cannot, and at the end of `fallbackParent` (the page) when nothing is selected.
 */
export function insertionPoint(doc: SiteDocument, selectedId: string | null, fallbackParent: string): { parentId: string; index?: number } {
  const selected = selectedId ? doc.nodes[selectedId] : undefined;
  if (!selected) return { parentId: fallbackParent };
  if (!LEAF_TYPES.has(selected.type)) return { parentId: selected.id };
  if (typeof selected.parentId !== 'string') return { parentId: fallbackParent };
  return { parentId: selected.parentId, index: siblingIndex(doc, selected.id).index + 1 };
}

/** How deep a node is below `rootId` (its children are depth 0). */
export function depthBelow(doc: SiteDocument, id: string, rootId: string): number {
  let depth = 0;
  let current = doc.nodes[id];
  const seen = new Set<string>();
  while (current && typeof current.parentId === 'string' && current.parentId !== rootId && !seen.has(current.id)) {
    seen.add(current.id);
    depth++;
    current = doc.nodes[current.parentId];
  }
  return depth;
}
