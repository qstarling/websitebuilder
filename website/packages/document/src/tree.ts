/**
 * @fileoverview Walking the node tree: a node's children in order, and its descendants.
 */

import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';

/** Each parent id (a node or page) mapped to its direct children, ordered by `order`. */
export type ChildrenIndex = ReadonlyMap<string, readonly Node[]>;

const byOrder = (a: Node, b: Node): number => (a.order ?? 0) - (b.order ?? 0);

/**
 * Builds a parent → children index in one pass over the nodes. Build it once and
 * pass it to `getChildren` / `getDescendantIds` when walking many nodes, instead
 * of rescanning the whole document for every parent.
 */
export function buildChildrenIndex(doc: SiteDocument): ChildrenIndex {
  const index = new Map<string, Node[]>();
  for (const node of Object.values(doc.nodes)) {
    if (node.parentId === null || node.parentId === undefined) continue;
    const siblings = index.get(node.parentId);
    if (siblings) siblings.push(node);
    else index.set(node.parentId, [node]);
  }
  for (const siblings of index.values()) siblings.sort(byOrder);
  return index;
}

/**
 * Returns the direct children of a node/page, ordered by `order`.
 */
export function getChildren(doc: SiteDocument, parentId: string, index?: ChildrenIndex): Node[] {
  if (index) return [...(index.get(parentId) ?? [])];
  return Object.values(doc.nodes)
    .filter((node) => node.parentId === parentId)
    .sort(byOrder);
}

/**
 * Returns the set of IDs for every descendant of a node/page (excluding itself).
 * Runs in time linear in the number of nodes.
 */
export function getDescendantIds(
  doc: SiteDocument,
  parentId: string,
  index: ChildrenIndex = buildChildrenIndex(doc),
): Set<string> {
  const ids = new Set<string>();
  const stack: string[] = [parentId];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const child of index.get(current) ?? []) {
      if (!ids.has(child.id)) {
        ids.add(child.id);
        stack.push(child.id);
      }
    }
  }
  return ids;
}
