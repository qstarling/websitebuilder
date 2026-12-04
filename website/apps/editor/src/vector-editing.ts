/**
 * Edits to a vector node's drawing as pure document transforms: its shapes (added, changed, removed,
 * restacked), its viewBox, and a new vector node drawn on the canvas. Geometry that needs real curve maths
 * (bounds, hit testing, transforms) is the vector geometry module's; these only move data around.
 */

import { addNodeToParent, createUniqueId, type Node, type SiteDocument, type VectorShape } from '@portfolio-blog/document';
import { setRect, type Rect } from './layout-editing';
import { insertChild } from './tree-editing';

/** A viewBox as numbers: min-x, min-y, width and height. */
export type ViewBox = Rect;

/** The renderer's default, used when a vector has no valid viewBox. */
export const DEFAULT_VIEW_BOX: ViewBox = { x: 0, y: 0, width: 100, height: 100 };

/** The renderer's (and the schema's) viewBox pattern; a test checks it against the renderer's. */
export const VIEW_BOX = /^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){3}$/;

/** Numbers as shapes store them: three decimals, like the geometry module writes them. */
export const round3 = (value: number): number => Math.round(value * 1000) / 1000 || 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isVector(node: Node | null | undefined): node is Node {
  return node?.type === 'vector';
}

/** The node's shapes, back to front. Entries that are not objects are left out; the renderer skips them too. */
export function shapesOf(node: Node | null | undefined): VectorShape[] {
  const shapes = node?.properties?.shapes;
  return Array.isArray(shapes) ? (shapes as unknown[]).filter(isRecord) as unknown as VectorShape[] : [];
}

export function viewBoxOf(node: Node | null | undefined): ViewBox {
  const text = node?.properties?.viewBox;
  if (typeof text !== 'string' || !VIEW_BOX.test(text.trim())) return DEFAULT_VIEW_BOX;
  const [x = 0, y = 0, width = 0, height = 0] = text.trim().split(/\s+/).map(Number);
  return { x, y, width, height };
}

/** A viewBox as the attribute text. Negative sizes cannot be drawn, so they are clamped to 0. */
export function formatViewBox(box: ViewBox): string {
  return [box.x, box.y, Math.max(0, box.width), Math.max(0, box.height)].map(round3).join(' ');
}

/** An id no shape of the node uses yet. */
export function newShapeId(shapes: readonly VectorShape[]): string {
  const taken = new Set(shapes.map((shape) => shape.id));
  return createUniqueId('shape', (id) => taken.has(id));
}

function withProperties(doc: SiteDocument, nodeId: string, patch: Record<string, unknown>): SiteDocument {
  const node = doc.nodes[nodeId];
  if (!isVector(node)) return doc;
  return { ...doc, nodes: { ...doc.nodes, [nodeId]: { ...node, properties: { ...node.properties, ...patch } } } };
}

/** Replaces every shape of the node. */
export function setShapes(doc: SiteDocument, nodeId: string, shapes: readonly VectorShape[]): SiteDocument {
  return withProperties(doc, nodeId, { shapes: [...shapes] });
}

/** Adds `shape` in front of the others. */
export function addShape(doc: SiteDocument, nodeId: string, shape: VectorShape): SiteDocument {
  return setShapes(doc, nodeId, [...shapesOf(doc.nodes[nodeId]), shape]);
}

/** `shapes` with each of `changed` in place of the shape with its id. */
export function replaceShapes(shapes: readonly VectorShape[], changed: readonly VectorShape[]): VectorShape[] {
  const byId = new Map(changed.map((shape) => [shape.id, shape]));
  return shapes.map((shape) => byId.get(shape.id) ?? shape);
}

/**
 * Puts changed shapes back by id, in place: what the geometry module's transforms return. A changed field set
 * to `undefined` is removed, so a shape can lose its rotation or become a path without the fields of a rect.
 */
export function updateShapes(doc: SiteDocument, nodeId: string, changed: readonly VectorShape[]): SiteDocument {
  return setShapes(doc, nodeId, replaceShapes(shapesOf(doc.nodes[nodeId]), changed));
}

/** Changes some fields of one shape; a field patched to `undefined` is removed. */
export function updateShape(doc: SiteDocument, nodeId: string, shapeId: string, patch: Partial<VectorShape>): SiteDocument {
  const shape = shapesOf(doc.nodes[nodeId]).find((s) => s.id === shapeId);
  if (!shape) return doc;
  const next: Record<string, unknown> = { ...shape, ...patch };
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
  return updateShapes(doc, nodeId, [next as unknown as VectorShape]);
}

export function removeShapes(doc: SiteDocument, nodeId: string, ids: readonly string[]): SiteDocument {
  const removed = new Set(ids);
  return setShapes(doc, nodeId, shapesOf(doc.nodes[nodeId]).filter((shape) => !removed.has(shape.id)));
}

/** How a shape moves in the stack: one step, or all the way. Later shapes paint over earlier ones. */
export type Restack = 'forward' | 'backward' | 'front' | 'back';

/** Moves a shape in the stack, or returns `null` when it is already at that end. */
export function reorderShape(doc: SiteDocument, nodeId: string, shapeId: string, to: Restack): SiteDocument | null {
  const shapes = shapesOf(doc.nodes[nodeId]);
  const from = shapes.findIndex((shape) => shape.id === shapeId);
  if (from < 0) return null;
  const last = shapes.length - 1;
  const target = { forward: Math.min(last, from + 1), backward: Math.max(0, from - 1), front: last, back: 0 }[to];
  if (target === from) return null;
  const [shape] = shapes.splice(from, 1);
  shapes.splice(target, 0, shape!);
  return setShapes(doc, nodeId, shapes);
}

export function setViewBox(doc: SiteDocument, nodeId: string, box: ViewBox): SiteDocument {
  return withProperties(doc, nodeId, { viewBox: formatViewBox(box) });
}

/** Shrinks or grows the viewBox to `bounds` (the union of the shapes' bounds) plus `padding`; nothing to fit is no change. */
export function fitViewBoxToContent(doc: SiteDocument, nodeId: string, bounds: Rect | null, padding = 0): SiteDocument {
  if (!bounds || bounds.width + bounds.height <= 0) return doc;
  return setViewBox(doc, nodeId, {
    x: bounds.x - padding,
    y: bounds.y - padding,
    width: bounds.width + padding * 2,
    height: bounds.height + padding * 2,
  });
}

/**
 * A new vector node where a drag on the canvas drew `rect` (in its parent's coordinates), holding `shape`, in one
 * edit. Its viewBox is `0 0 width height`, so one viewBox unit is one pixel when it is drawn.
 */
export function vectorNodeFromDrag(
  doc: SiteDocument,
  at: { parentId: string; index?: number },
  rect: Rect,
  breakpoint: string,
  shape: (viewBox: ViewBox) => VectorShape,
): { document: SiteDocument; nodeId: string } {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const viewBox = { x: 0, y: 0, width, height };
  const properties = { label: 'Vector', viewBox: formatViewBox(viewBox), shapes: [shape(viewBox)] };
  const { document: added, node } = addNodeToParent(doc, at.parentId, 'vector', properties);
  const placed = insertChild(added, at.parentId, node, at.index);
  return { document: setRect(placed, node.id, breakpoint, { x: rect.x, y: rect.y, width, height }), nodeId: node.id };
}
