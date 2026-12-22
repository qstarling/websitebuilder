import { createEmptyDocument, getDocumentErrors, type Node, type SiteDocument, type Timeline } from '@portfolio-blog/document';
import { renderPage } from '@portfolio-blog/renderer';
import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import {
  componentUses,
  componentView,
  COMPONENT_VIEW_PAGE,
  detachInstance,
  insertInstance,
  instancesOf,
  listComponents,
  makeComponent,
  owningComponent,
  wouldContainItself,
} from './components';
import { createEditorActions } from './editor-actions';
import { createDocumentHistory } from './history';
import { createSelection } from './selection';
import { childrenOf, cloneSubtree, depthBelow, holdsLockedBlock, duplicateNode, insertChild, insertionPoint, moveAmongSiblings } from './tree-editing';

function doc(nodes: Node[]): SiteDocument {
  const result = createEmptyDocument();
  result.pages.home = { id: 'home', route: '/', title: 'Home' };
  for (const node of nodes) result.nodes[node.id] = node;
  return result;
}
const n = (id: string, type: Node['type'], parentId: string | null, order = 0, extra: Partial<Node> = {}): Node =>
  ({ id, type, parentId, order, properties: {}, ...extra });
const ids = (d: SiteDocument, parent: string) => childrenOf(d, parent).map((node) => node.id);

describe('tree editing', () => {
  const base = doc([
    n('a', 'text', 'home', 0),
    n('box', 'container', 'home', 1),
    n('inner', 'text', 'box', 0),
    n('c', 'text', 'home', 2),
  ]);

  it('inserts at a position and renumbers the siblings', () => {
    const next = insertChild(base, 'home', n('new', 'text', 'home', 99), 1);
    expect(ids(next, 'home')).toEqual(['a', 'new', 'box', 'c']);
    expect(childrenOf(next, 'home').map((node) => node.order)).toEqual([0, 1, 2, 3]);
  });

  it('moves among siblings, and refuses past either end', () => {
    expect(ids(moveAmongSiblings(base, 'c', -1)!, 'home')).toEqual(['a', 'c', 'box']);
    expect(ids(moveAmongSiblings(base, 'a', 1)!, 'home')).toEqual(['box', 'a', 'c']);
    expect(moveAmongSiblings(base, 'a', -1)).toBeNull();
    expect(moveAmongSiblings(base, 'c', 1)).toBeNull();
  });

  it('duplicates a subtree with fresh ids, right after the original', () => {
    const copy = duplicateNode(base, 'box')!;
    expect(ids(copy.document, 'home')).toEqual(['a', 'box', copy.id, 'c']);
    const copiedChildren = childrenOf(copy.document, copy.id);
    expect(copiedChildren).toHaveLength(1);
    expect(copiedChildren[0]!.id).not.toBe('inner');
    expect(getDocumentErrors(copy.document)).toEqual([]);
  });

  it('points a copied play started inside the subtree at the copy, and one started outside at the original', () => {
    const fade: Timeline = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }] };
    const animated: SiteDocument = { ...base, animations: { fade }, nodes: { ...base.nodes, inner: { ...base.nodes.inner!, animations: [
      { timelineId: 'fade', trigger: 'hover', triggerNodeId: 'box' },
      { timelineId: 'fade', trigger: 'focus', triggerNodeId: 'a' },
      { timelineId: 'fade', trigger: 'load' },
    ] } } };
    const copy = duplicateNode(animated, 'box')!;
    const inner = childrenOf(copy.document, copy.id)[0]!;
    expect(inner.animations).toEqual([
      { timelineId: 'fade', trigger: 'hover', triggerNodeId: copy.id },
      { timelineId: 'fade', trigger: 'focus', triggerNodeId: 'a' },
      { timelineId: 'fade', trigger: 'load' },
    ]);
    expect(copy.document.nodes.inner!.animations![0]!.triggerNodeId).toBe('box');
    expect(getDocumentErrors(copy.document)).toEqual([]);
  });

  it('refuses to copy a subtree holding a locked block, whose content is bound to its id', () => {
    const locked = doc([...Object.values(base.nodes), n('lock', 'locked', 'box', 1, { properties: { label: 'Locked' } })]);
    expect(holdsLockedBlock(locked, 'box')).toBe(true);
    expect(holdsLockedBlock(locked, 'lock')).toBe(true);
    expect(holdsLockedBlock(locked, 'a')).toBe(false);
    expect(duplicateNode(locked, 'box')).toBeNull();
    expect(duplicateNode(locked, 'lock')).toBeNull();
    expect(() => cloneSubtree(locked, 'box')).toThrow('locked block');
    expect(duplicateNode(locked, 'a')).not.toBeNull();
  });

  it('adds inside a container, after a leaf, or at the end of the page', () => {
    expect(insertionPoint(base, 'box', 'home')).toEqual({ parentId: 'box' });
    expect(insertionPoint(base, 'a', 'home')).toEqual({ parentId: 'home', index: 1 });
    expect(insertionPoint(base, null, 'home')).toEqual({ parentId: 'home' });
  });

  it('measures depth below the page', () => {
    expect(depthBelow(base, 'a', 'home')).toBe(0);
    expect(depthBelow(base, 'inner', 'home')).toBe(1);
  });
});

describe('components', () => {
  const page = doc([
    n('title', 'heading', 'home', 0, { properties: { text: 'Hi' } }),
    n('card', 'container', 'home', 1, { layout: [{ breakpoint: 'base', x: 0, y: 0, width: 100, height: 50 }], style: { padding: 8 } }),
    n('card-text', 'text', 'card', 0, { properties: { text: 'Card' } }),
  ]);

  it('makes a component in place, and the page renders the same', () => {
    const made = makeComponent(page, 'card', 'Card')!;
    const next = made.document;
    expect(getDocumentErrors(next)).toEqual([]);
    expect(listComponents(next).map((node) => node.id)).toEqual(['card']);
    expect(next.nodes.card!.parentId).toBeNull();
    expect(next.nodes.card!.layout).toBeUndefined();
    const instance = next.nodes[made.instanceId]!;
    expect(instance).toMatchObject({ type: 'component', parentId: 'home', order: 1, properties: { component: 'card' } });
    expect(instance.layout).toEqual(page.nodes.card!.layout);
    expect(ids(next, 'home')).toEqual(['title', made.instanceId]);

    const html = renderPage(next, 'home').html;
    expect(html).toContain('data-component="card"><div data-node-id="card"');
    expect(html).toContain('Card</p>');
  });

  it('inserts more instances, and counts them', () => {
    const { document: made } = makeComponent(page, 'card', 'Card')!;
    const inserted = insertInstance(made, 'card', 'home', 0);
    expect(ids(inserted.document, 'home')[0]).toBe(inserted.id);
    expect(instancesOf(inserted.document, 'card')).toHaveLength(2);
  });

  it('detaches an instance into a copy that can be edited on its own', () => {
    const { document: made, instanceId } = makeComponent(page, 'card', 'Card')!;
    const detached = detachInstance(made, instanceId)!;
    const d = detached.document;
    expect(getDocumentErrors(d)).toEqual([]);
    expect(d.nodes[instanceId]).toBeUndefined();
    expect(d.nodes[detached.id]).toMatchObject({ type: 'container', parentId: 'home', order: 1, style: { padding: 8 } });
    expect(d.nodes[detached.id]!.layout).toEqual(page.nodes.card!.layout);
    expect(childrenOf(d, detached.id).map((node) => node.properties?.text)).toEqual(['Card']);
    // The component itself is untouched.
    expect(d.nodes.card!.parentId).toBeNull();
  });

  it('refuses to detach an instance of a component holding a locked block', () => {
    const locked = doc([...Object.values(page.nodes), n('lock', 'locked', 'card', 1, { properties: { label: 'Locked' } })]);
    const { document: made, instanceId } = makeComponent(locked, 'card', 'Card')!;
    expect(detachInstance(made, instanceId)).toBeNull();
  });

  it('shows a component on a page of its own for editing', () => {
    const { document: made } = makeComponent(page, 'card', 'Card')!;
    const view = componentView(made, 'card');
    expect(view.nodes.card!.parentId).toBe(COMPONENT_VIEW_PAGE);
    expect(renderPage(view, COMPONENT_VIEW_PAGE).html).toContain('Card</p>');
    // The real document is unchanged.
    expect(made.nodes.card!.parentId).toBeNull();
  });

  it('refuses to put a component inside itself, directly or through another one', () => {
    let d = makeComponent(page, 'card', 'Card')!.document;
    expect(owningComponent(d, 'card-text')).toBe('card');
    expect(wouldContainItself(d, 'card', 'card')).toBe(true);
    expect(wouldContainItself(d, 'card', 'home')).toBe(false);

    // "wrap" holds an instance of "card"; card must not then hold an instance of wrap.
    d = { ...d, nodes: { ...d.nodes, wrap: n('wrap', 'container', null), w1: n('w1', 'component', 'wrap', 0, { properties: { component: 'card' } }) } };
    expect(componentUses(d, 'wrap', 'card')).toBe(true);
    expect(wouldContainItself(d, 'wrap', 'card-text')).toBe(true);
    expect(wouldContainItself(d, 'card', 'wrap')).toBe(false);
  });
});

describe('copying a locked block', () => {
  it('says why duplicating or detaching is refused, and leaves the document as it was', () => {
    createRoot((dispose) => {
      const page = doc([
        n('card', 'container', 'home', 0),
        n('lock', 'locked', 'card', 0, { properties: { label: 'Locked' } }),
      ]);
      const { document: initial, instanceId } = makeComponent(page, 'card', 'Card')!;
      const history = createDocumentHistory({ initial, setStatus: vi.fn(), changed: vi.fn(), busy: () => false, shown: vi.fn() });
      const selection = createSelection(history.document, vi.fn());
      const setStatus = vi.fn();
      const actions = createEditorActions({ document: history.document, selection, commit: history.commit, setStatus, removed: vi.fn() });
      selection.setActivePageId('home');
      selection.setSelectedNodeId(instanceId);
      actions.detachSelected();
      expect(setStatus).toHaveBeenLastCalledWith('Not detached: the component contains a locked block, which cannot be copied yet.');
      expect(history.document()).toBe(initial);
      selection.setSelectedNodeId('lock');
      actions.duplicateSelected();
      expect(setStatus).toHaveBeenLastCalledWith('Not duplicated: it contains a locked block, which cannot be copied yet.');
      expect(history.document()).toBe(initial);
      expect(history.history().past).toHaveLength(0);
      dispose();
    });
  });
});
