/**
 * What the toolbar, the sidebar and the inspector's buttons do to the document: add and delete
 * pages, elements, components, posts and projects. Each edit is built by a pure helper
 * (`tree-editing.ts`, `components.ts`, the document package) and applied through `commit`.
 */

import type { Accessor } from 'solid-js';
import {
  addContentItem,
  addNodeToParent,
  createNode,
  createUniqueId,
  getContentItem,
  removeContentItem,
  removeNodeWithDescendants,
  withoutPageInNav,
  type ContentKind,
  type NodeType,
  type Page,
  type SiteDocument,
} from '@portfolio-blog/document';
import {
  componentName,
  deleteComponent,
  detachInstance,
  insertInstance,
  instanceTarget,
  instancesOf,
  listComponents,
  makeComponent,
  nodeBudgetProblem,
  wouldContainItself,
} from './components';
import type { ContentSelection } from './ContentEditor';
import { idInUse } from './editor-state';
import { layerName } from './inspector-state';
import type { Selection } from './selection';
import { LOCKED_COPY, duplicateNode, holdsLockedBlock, insertChild, insertionPoint, moveAmongSiblings } from './tree-editing';

/** What the Add buttons create, in toolbar order. Components are added from the Components list. */
export const ADDABLE: { type: NodeType; label: string; properties: Record<string, unknown> }[] = [
  { type: 'heading', label: 'heading', properties: { text: 'New heading', level: 2 } },
  { type: 'text', label: 'text', properties: { text: 'Add some text...' } },
  { type: 'section', label: 'section', properties: { label: 'New section' } },
  { type: 'container', label: 'container', properties: { label: 'New container' } },
  { type: 'image', label: 'image', properties: { src: '', alt: '' } },
  { type: 'button', label: 'button', properties: { label: 'Button', href: '' } },
  { type: 'interactive', label: 'link block', properties: { kind: 'link', label: 'Link block', href: '/' } },
  { type: 'vector', label: 'vector', properties: { label: 'Vector', viewBox: '0 0 100 100', shapes: [] } },
  // Shows no scene until one is picked or started in its panel, or a model is uploaded there, which makes one.
  { type: 'model3d', label: '3D model', properties: { label: '3D model' } },
  // Shows the site's navigation (the Site tab's links); its label names it for screen readers.
  { type: 'nav', label: 'navigation', properties: {} },
];

export interface EditorActionDeps {
  document: Accessor<SiteDocument>;
  selection: Selection;
  commit(next: SiteDocument): boolean;
  setStatus(status: string): void;
  /** Says that the edit just applied removed something, with an Undo, rather than asking first. */
  removed(message: string): void;
}

export type EditorActions = ReturnType<typeof createEditorActions>;

export function createEditorActions(deps: EditorActionDeps) {
  const { document, selection: sel, commit } = deps;
  const select = sel.setSelectedNodeId;
  /** Where a new element goes: inside the selected container, after the selected element, or at the end of the page. */
  const insertAt = () => insertionPoint(document(), sel.selectedNodeId(), sel.insertionRoot());

  /**
   * Applies an edit that adds component instances, unless it would make a page render more nodes
   * than the renderer allows (M4): nested instances multiply, and past the budget part of the page
   * would be left out. Returns whether it was applied.
   */
  function commitWithinBudget(next: SiteDocument, refusal: string): boolean {
    const problem = nodeBudgetProblem(document(), next, sel.editingComponent());
    if (problem !== null) {
      deps.setStatus(`${refusal}: ${problem}`);
      return false;
    }
    return commit(next);
  }

  /** Why an instance of `componentId` cannot be inserted where a new element would go, or null. */
  function insertProblem(componentId: string): string | null {
    return wouldContainItself(document(), componentId, insertAt().parentId) ? 'A component cannot contain itself.' : null;
  }

  return {
    addPage() {
      sel.setEditingComponent(null);
      sel.setContentSelection(null);
      const doc = document();
      const id = createUniqueId('page', (candidate) => idInUse(doc, candidate));
      const page: Page = { id, route: `/${id}`, title: 'Untitled page' };
      if (!commit({ ...doc, pages: { ...doc.pages, [id]: page } })) return;
      sel.setActivePageId(id);
      select(null);
    },

    deleteActivePage() {
      if (Object.keys(document().pages).length === 1) return;
      const id = sel.activePageId();
      const title = document().pages[id]?.title ?? id;
      // The page's id is the parent id of its top-level nodes, so this removes everything on it, and its links go too.
      const next = withoutPageInNav(removeNodeWithDescendants(document(), id), id);
      const linked = next.site?.nav !== document().site?.nav;
      const pages = { ...next.pages };
      delete pages[id];
      if (!commit({ ...next, pages })) return;
      sel.setActivePageId(Object.keys(pages)[0] ?? '');
      select(null);
      deps.removed(`Page “${title}” deleted${linked ? ' (and its navigation link)' : ''}`);
    },

    addNode(type: NodeType, properties: Record<string, unknown>) {
      const at = insertAt();
      const { document: added, node } = addNodeToParent(document(), at.parentId, type, structuredClone(properties));
      if (commit(insertChild(added, at.parentId, node, at.index))) select(node.id);
    },

    /** The id a new locked block gets: its lock is bound to it, so it is chosen before the lock is made. */
    newLockedId: () => createUniqueId('locked', (candidate) => idInUse(document(), candidate)),

    /** Adds a locked block with `id` where a new element goes; false if the id was taken meanwhile or it is refused. */
    addLocked(id: string, properties: Record<string, unknown>): boolean {
      if (idInUse(document(), id)) {
        deps.setStatus('Not added: another element has taken its id meanwhile. Add the locked content again.');
        return false;
      }
      const at = insertAt();
      if (!commit(insertChild(document(), at.parentId, createNode(id, 'locked', at.parentId, 0, properties), at.index))) return false;
      select(id);
      return true;
    },

    deleteSelectedNode() {
      const id = sel.removableSelection();
      const node = id ? document().nodes[id] : undefined;
      if (!id || !node) return;
      const name = layerName(document(), node);
      if (!commit(removeNodeWithDescendants(document(), id))) return;
      select(null);
      deps.removed(`“${name}” deleted`);
    },

    duplicateSelected() {
      const id = sel.removableSelection();
      if (id && holdsLockedBlock(document(), id)) {
        deps.setStatus(`Not duplicated: it contains ${LOCKED_COPY}`);
        return;
      }
      const copy = id ? duplicateNode(document(), id) : null;
      if (copy && commitWithinBudget(copy.document, 'Not duplicated')) select(copy.id);
    },

    moveSelected(delta: number) {
      const id = sel.removableSelection();
      const next = id ? moveAmongSiblings(document(), id, delta) : null;
      if (next) commit(next);
    },

    /** Turns the selected element into a component, leaving an instance where it was. */
    makeSelectedComponent() {
      const node = sel.selectedNode();
      if (!node) return;
      const taken = listComponents(document()).map((component) => componentName(component).toLowerCase());
      let name = layerName(document(), node);
      if (name === node.type) name = 'Component';
      for (let n = 2; taken.includes(name.toLowerCase()); n++) name = `${name.replace(/ \d+$/, '')} ${n}`;
      const made = makeComponent(document(), node.id, name);
      if (made && commit(made.document)) select(made.instanceId);
    },

    insertProblem,

    insertComponent(componentId: string) {
      if (insertProblem(componentId)) return;
      const at = insertAt();
      const inserted = insertInstance(document(), componentId, at.parentId, at.index);
      if (commitWithinBudget(inserted.document, 'Not inserted')) select(inserted.id);
    },

    detachSelected() {
      const id = sel.selectedNodeId();
      const target = id ? instanceTarget(document().nodes[id]) : null;
      if (target !== null && holdsLockedBlock(document(), target)) {
        deps.setStatus(`Not detached: the component contains ${LOCKED_COPY}`);
        return;
      }
      const detached = id ? detachInstance(document(), id) : null;
      if (detached && commit(detached.document)) select(detached.id);
    },

    deleteEditedComponent() {
      const id = sel.editingComponent();
      if (!id || instancesOf(document(), id).length > 0) return;
      const name = componentName(document().nodes[id]);
      if (!commit(deleteComponent(document(), id))) return;
      sel.stopEditingComponent();
      deps.removed(`Component “${name}” deleted`);
    },

    addContent(kind: ContentKind) {
      const { document: next, item } = addContentItem(document(), kind);
      if (commit(next)) sel.openContent({ kind, id: item.id });
    },

    deleteContent(selection: ContentSelection) {
      if (selection.id === null) return;
      const title = getContentItem(document(), selection.kind, selection.id)?.title ?? selection.id;
      if (!commit(removeContentItem(document(), selection.kind, selection.id))) return;
      sel.openContent({ kind: selection.kind, id: null });
      deps.removed(`${selection.kind === 'posts' ? 'Post' : 'Project'} “${title}” deleted`);
    },
  };
}
