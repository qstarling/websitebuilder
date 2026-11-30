import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createEmptyDocument, validateNode, type Node, type SiteDocument, type VectorShape } from '@portfolio-blog/document';
import {
  DEFAULT_VIEW_BOX,
  VIEW_BOX,
  addShape,
  fitViewBoxToContent,
  formatViewBox,
  newShapeId,
  removeShapes,
  reorderShape,
  setViewBox,
  shapesOf,
  updateShape,
  updateShapes,
  vectorNodeFromDrag,
  viewBoxOf,
} from './vector-editing';

const rect = (id: string, extra: Partial<VectorShape> = {}): VectorShape => ({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, ...extra });

function docWith(shapes: unknown[], viewBox: unknown = '0 0 100 50'): SiteDocument {
  const base = createEmptyDocument();
  const node: Node = { id: 'v', type: 'vector', parentId: 'home', order: 0, properties: { label: 'Logo', viewBox, shapes } };
  return { ...base, pages: { home: { id: 'home', route: '/', title: 'Home' } }, nodes: { v: node } };
}

const ids = (doc: SiteDocument) => shapesOf(doc.nodes.v).map((shape) => shape.id);

describe('reading a vector', () => {
  it('reads shapes and the viewBox, skipping what the renderer would', () => {
    const doc = docWith([rect('a'), 'junk', null, rect('b')], ' 0 0 100 50 ');
    expect(ids(doc)).toEqual(['a', 'b']);
    expect(viewBoxOf(doc.nodes.v)).toEqual({ x: 0, y: 0, width: 100, height: 50 });
    expect(viewBoxOf(docWith([], '0 0 <script>').nodes.v)).toEqual(DEFAULT_VIEW_BOX);
    expect(viewBoxOf(docWith([], 7).nodes.v)).toEqual(DEFAULT_VIEW_BOX);
    expect(shapesOf(undefined)).toEqual([]);
  });

  it('reads the viewBox by the renderer’s own pattern', () => {
    const nodes = readFileSync(new URL('../../../packages/renderer/src/nodes.ts', import.meta.url), 'utf8');
    const renderer = /const VIEWBOX = \/(.+)\/;/.exec(nodes)?.[1];
    expect(renderer, 'packages/renderer/src/nodes.ts no longer defines VIEWBOX as a regex literal').toBeDefined();
    expect(VIEW_BOX.source).toBe(renderer);
  });

  it('writes a viewBox with three decimals and no negative size', () => {
    expect(formatViewBox({ x: -1.23456, y: 0, width: 10.0004, height: -3 })).toBe('-1.235 0 10 0');
  });
});

describe('editing shapes', () => {
  it('adds, changes, removes and restacks shapes', () => {
    let doc = addShape(docWith([rect('a')]), 'v', rect('b'));
    expect(ids(doc)).toEqual(['a', 'b']);
    doc = updateShape(doc, 'v', 'a', { fill: 'red', rotation: 30 });
    doc = updateShape(doc, 'v', 'a', { rotation: undefined });
    expect(shapesOf(doc.nodes.v)[0]).toEqual({ ...rect('a'), fill: 'red' });
    expect(updateShape(doc, 'v', 'missing', { fill: 'blue' })).toBe(doc);

    doc = updateShapes(doc, 'v', [{ id: 'b', type: 'path', d: 'M0 0 L1 1' }]);
    expect(shapesOf(doc.nodes.v)[1]).toEqual({ id: 'b', type: 'path', d: 'M0 0 L1 1' });

    doc = addShape(doc, 'v', rect('c'));
    expect(ids(reorderShape(doc, 'v', 'a', 'forward')!)).toEqual(['b', 'a', 'c']);
    expect(ids(reorderShape(doc, 'v', 'a', 'front')!)).toEqual(['b', 'c', 'a']);
    expect(ids(reorderShape(doc, 'v', 'c', 'back')!)).toEqual(['c', 'a', 'b']);
    expect(reorderShape(doc, 'v', 'a', 'backward')).toBeNull();
    expect(reorderShape(doc, 'v', 'nope', 'front')).toBeNull();

    expect(ids(removeShapes(doc, 'v', ['a', 'c']))).toEqual(['b']);
    expect(validateNode(doc.nodes.v)).toBe(true);
  });

  it('leaves nodes that are not vectors alone', () => {
    const doc = docWith([]);
    const text = { ...doc, nodes: { ...doc.nodes, t: { id: 't', type: 'text' as const, parentId: 'home', properties: { text: 'Hi' } } } };
    expect(addShape(text, 't', rect('a'))).toBe(text);
  });

  it('makes ids no shape uses', () => {
    const shapes = [rect('a')];
    const id = newShapeId(shapes);
    expect(id).toMatch(/^shape-[a-z0-9]{6}$/);
    expect(id).not.toBe('a');
  });
});

describe('the viewBox', () => {
  it('is set, and fitted to the content with padding', () => {
    expect(setViewBox(docWith([]), 'v', { x: 0, y: 0, width: 20, height: 10 }).nodes.v!.properties!.viewBox).toBe('0 0 20 10');
    const fitted = fitViewBoxToContent(docWith([]), 'v', { x: 5, y: 5, width: 10, height: 20 }, 2);
    expect(fitted.nodes.v!.properties!.viewBox).toBe('3 3 14 24');
    const doc = docWith([]);
    expect(fitViewBoxToContent(doc, 'v', null)).toBe(doc);
  });
});

describe('a vector drawn on the canvas', () => {
  it('becomes one node with its first shape, sized by the drag and placed at the breakpoint', () => {
    const doc = { ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } } };
    const { document, nodeId } = vectorNodeFromDrag(doc, { parentId: 'home' }, { x: 10.4, y: 20, width: 80.6, height: 40 }, 'md', (box) => rect('s', { width: box.width, height: box.height }));
    const node = document.nodes[nodeId]!;
    expect(node.type).toBe('vector');
    expect(node.parentId).toBe('home');
    expect(node.properties).toEqual({ label: 'Vector', viewBox: '0 0 81 40', shapes: [rect('s', { width: 81, height: 40 })] });
    expect(node.layout).toEqual([{ breakpoint: 'md', x: 10, y: 20, width: 81, height: 40 }]);
    expect(validateNode(node)).toBe(true);
  });
});
