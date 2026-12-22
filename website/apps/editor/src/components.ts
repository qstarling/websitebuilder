/**
 * Components: reusable pieces of a page. A component is a detached node (`parentId: null`) and its
 * subtree; an instance is a `component` node whose `properties.component` names it. The renderer
 * draws each instance as the component, so editing the component changes every instance.
 */

import { addNodeToParent, createUniqueId, removeNodeWithDescendants, withoutSiteComponent, type Node, type SiteDocument } from '@portfolio-blog/document';
import { MAX_RENDERED_NODES, pagesOverNodeBudget, renderedNodeCount } from '@portfolio-blog/renderer';
import { idInUse } from './editor-state';
import { cloneSubtree, holdsLockedBlock, insertChild, siblingIndex, subtree, withNodes } from './tree-editing';

/** The id of the made-up page the canvas shows while a component is being edited. Not a valid generated id, so it never clashes. */
export const COMPONENT_VIEW_PAGE = '__component-view__';

export function isComponent(node: Node | undefined): node is Node {
  return node !== undefined && node.parentId === null;
}

/** The component an instance shows, if it is an instance. */
export function instanceTarget(node: Node | undefined): string | null {
  if (node?.type !== 'component') return null;
  const id = node.properties?.component;
  return typeof id === 'string' && id !== '' ? id : null;
}

export function componentName(node: Node | undefined): string {
  const label = node?.properties?.label;
  return typeof label === 'string' && label.trim() !== '' ? label : node?.id ?? 'Missing component';
}

/** Every component, by name. */
export function listComponents(doc: SiteDocument): Node[] {
  return Object.values(doc.nodes)
    .filter((node) => node.parentId === null)
    .sort((a, b) => componentName(a).localeCompare(componentName(b)));
}

/** Instances of `componentId` anywhere in the document (on pages or inside other components). */
export function instancesOf(doc: SiteDocument, componentId: string): Node[] {
  return Object.values(doc.nodes).filter((node) => instanceTarget(node) === componentId);
}

/** The component a node is part of (its detached top ancestor), or null when it is on a page. */
export function owningComponent(doc: SiteDocument, id: string): string | null {
  const seen = new Set<string>();
  let current = doc.nodes[id];
  while (current && !seen.has(current.id)) {
    if (current.parentId === null) return current.id;
    if (typeof current.parentId !== 'string') return null;
    seen.add(current.id);
    current = doc.nodes[current.parentId];
  }
  return null;
}

/** Whether `componentId` shows `otherId` somewhere inside it, directly or through other components. */
export function componentUses(doc: SiteDocument, componentId: string, otherId: string, seen = new Set<string>()): boolean {
  if (seen.has(componentId)) return false;
  seen.add(componentId);
  for (const node of subtree(doc, componentId)) {
    const target = instanceTarget(node);
    if (target === null) continue;
    if (target === otherId || componentUses(doc, target, otherId, seen)) return true;
  }
  return false;
}

/** Whether an instance of `componentId` under `parentId` would make a component contain itself. */
export function wouldContainItself(doc: SiteDocument, componentId: string, parentId: string): boolean {
  const owner = owningComponent(doc, parentId);
  return owner !== null && (owner === componentId || componentUses(doc, componentId, owner));
}

function withoutLayout(node: Node): Node {
  const { layout: _layout, ...rest } = node;
  return rest;
}

/**
 * The document as the canvas shows it while `componentId` is edited: the component on a page of
 * its own, so the renderer and the layout solver draw it like any page.
 */
export function componentView(doc: SiteDocument, componentId: string): SiteDocument {
  const component = doc.nodes[componentId];
  if (!component) return doc;
  return {
    ...doc,
    pages: { ...doc.pages, [COMPONENT_VIEW_PAGE]: { id: COMPONENT_VIEW_PAGE, route: '/', title: componentName(component) } },
    nodes: { ...doc.nodes, [componentId]: { ...withoutLayout(component), parentId: COMPONENT_VIEW_PAGE, order: 0 } },
  };
}

/**
 * Turns a node on a page into a component: the node and its subtree move off the page into the
 * component, and an instance takes its place (same position among its siblings, same rects).
 */
export function makeComponent(doc: SiteDocument, nodeId: string, name: string): { document: SiteDocument; instanceId: string } | null {
  const node = doc.nodes[nodeId];
  if (!node || typeof node.parentId !== 'string' || node.type === 'component') return null;
  const instanceId = createUniqueId('instance', (candidate) => idInUse(doc, candidate));
  const instance: Node = {
    id: instanceId,
    type: 'component',
    parentId: node.parentId,
    order: node.order ?? 0,
    ...(node.layout ? { layout: node.layout } : {}),
    properties: { component: nodeId },
  };
  const { order: _order, ...rest } = withoutLayout(node);
  const component: Node = { ...rest, parentId: null, properties: { ...node.properties, label: name } };
  return { document: { ...doc, nodes: { ...doc.nodes, [nodeId]: component, [instanceId]: instance } }, instanceId };
}

/** Adds an instance of `componentId` at the given place. */
export function insertInstance(doc: SiteDocument, componentId: string, parentId: string, index?: number): { document: SiteDocument; id: string } {
  const { document: added, node } = addNodeToParent(doc, parentId, 'component', { component: componentId });
  return { document: insertChild(added, parentId, node, index), id: node.id };
}

/**
 * Replaces an instance with a copy of its component's content that can be edited on its own. The
 * copy takes the instance's place and rects. Null when the component is missing, or its content
 * holds a locked block (see `holdsLockedBlock`).
 */
export function detachInstance(doc: SiteDocument, instanceId: string): { document: SiteDocument; id: string } | null {
  const instance = doc.nodes[instanceId];
  const target = instanceTarget(instance);
  if (!instance || typeof instance.parentId !== 'string' || target === null || !isComponent(doc.nodes[target])) return null;
  if (holdsLockedBlock(doc, target)) return null;
  const copy = cloneSubtree(doc, target);
  const root = copy.nodes[0]!;
  // The copy keeps the component's name as its layer name, and takes the instance's place.
  const { layout: _layout, ...rootWithoutLayout } = root;
  copy.nodes[0] = instance.layout ? { ...rootWithoutLayout, layout: instance.layout } : rootWithoutLayout;
  const { index } = siblingIndex(doc, instanceId);
  const without = removeNodeWithDescendants(doc, instanceId);
  const withCopy = withNodes(without, copy.nodes);
  return { document: insertChild(withCopy, instance.parentId, withCopy.nodes[copy.rootId]!, index), id: copy.rootId };
}

/**
 * Removes a component and its content. Instances of it are left in place (they render empty); a site header or footer
 * that showed it goes back to the built-in one.
 */
export function deleteComponent(doc: SiteDocument, componentId: string): SiteDocument {
  return withoutSiteComponent(removeNodeWithDescendants(doc, componentId), componentId);
}

/**
 * Why `after` is refused for rendering too much, or null: an edit (such as inserting an instance)
 * must not make a page render more nodes than the renderer's budget, since each instance is drawn
 * as a whole copy of its component and nesting multiplies them. Past the budget the renderer leaves
 * part of the page out, so the canvas and the published site would both be cut short.
 *
 * Pages that were already over the budget before the edit (an imported document) are left to the
 * renderer's own warning. While a component is being edited (`editingComponent`), its view on the
 * canvas is checked the same way, even where no page uses it yet.
 */
export function nodeBudgetProblem(before: SiteDocument, after: SiteDocument, editingComponent: string | null = null): string | null {
  const limit = MAX_RENDERED_NODES.toLocaleString('en-US');
  const alreadyOver = new Set(pagesOverNodeBudget(before));
  const page = pagesOverNodeBudget(after).find((id) => !alreadyOver.has(id));
  if (page !== undefined) {
    const title = after.pages[page]?.title?.trim() || page;
    return `the page "${title}" would show more than ${limit} elements, the most a page can render.`;
  }
  if (editingComponent !== null && isComponent(after.nodes[editingComponent])) {
    const count = (doc: SiteDocument) =>
      isComponent(doc.nodes[editingComponent]) ? renderedNodeCount(componentView(doc, editingComponent), COMPONENT_VIEW_PAGE) : 0;
    if (count(after) > MAX_RENDERED_NODES && count(before) <= MAX_RENDERED_NODES) {
      return `this component would show more than ${limit} elements, the most a page can render.`;
    }
  }
  return null;
}
