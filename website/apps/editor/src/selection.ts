/**
 * What the editor has open: the active page, the selected element, the post, project or listing
 * in the workspace, and the component being edited. Kept valid when the document changes under it
 * (undo, another tab), and reset when another project opens.
 */

import { createMemo, createSignal, type Accessor } from 'solid-js';
import { getContentItem, type SiteDocument } from '@portfolio-blog/document';
import { COMPONENT_VIEW_PAGE, componentView, isComponent } from './components';
import type { ContentSelection } from './ContentEditor';

export type Selection = ReturnType<typeof createSelection>;

const firstPage = (doc: SiteDocument) => Object.keys(doc.pages)[0] ?? '';

/** `clearFields` is called whenever the open thing changes: an error belongs to the field it was shown beside. */
export function createSelection(document: Accessor<SiteDocument>, clearFields: () => void) {
  const [activePageId, setActivePageId] = createSignal(firstPage(document()));
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  /** The post, project or listing open in the workspace instead of the active page, if any. */
  const [contentSelection, setContentSelection] = createSignal<ContentSelection | null>(null);
  /** The component open for editing; while set, the canvas shows it instead of the active page. */
  const [editingComponent, setEditingComponent] = createSignal<string | null>(null);

  const selectedNode = createMemo(() => {
    const id = selectedNodeId();
    return id ? document().nodes[id] ?? null : null;
  });

  function stopEditingComponent() {
    setEditingComponent(null);
    setSelectedNodeId(null);
  }

  return {
    activePageId,
    setActivePageId,
    selectedNodeId,
    setSelectedNodeId,
    selectedNode,
    contentSelection,
    setContentSelection,
    editingComponent,
    setEditingComponent,
    /** The page id the canvas renders: the active page, or the made-up page holding the edited component. */
    viewRoot: () => (editingComponent() ? COMPONENT_VIEW_PAGE : activePageId()),
    /** `doc` as the canvas shows it: as is, or reduced to the component being edited. */
    viewOf(doc: SiteDocument): SiteDocument {
      const id = editingComponent();
      return id ? componentView(doc, id) : doc;
    },
    /** The parent new elements go into when nothing is selected: the page, or the component being edited. */
    insertionRoot: () => editingComponent() ?? activePageId(),
    /** The selected element, unless it is the component being edited (which is removed from the Components list instead). */
    removableSelection() {
      const id = selectedNodeId();
      return id && id !== editingComponent() ? id : null;
    },

    /** Shows a page on the canvas, leaving any component being edited. */
    showPage(id: string) {
      setEditingComponent(null);
      setActivePageId(id);
      setSelectedNodeId(null);
    },
    openContent(selection: ContentSelection | null) {
      if (selection) setEditingComponent(null);
      setContentSelection(selection);
      setSelectedNodeId(null);
      clearFields();
    },
    editComponent(id: string) {
      setContentSelection(null);
      setEditingComponent(id);
      setSelectedNodeId(null);
    },
    stopEditingComponent,

    /** After the document was replaced: keeps the active page and selection where they still exist. */
    keepValid(doc: SiteDocument) {
      if (!doc.pages[activePageId()]) setActivePageId(firstPage(doc));
      const selected = selectedNodeId();
      if (selected && !doc.nodes[selected]) setSelectedNodeId(null);
      const open = contentSelection();
      if (open?.id && !getContentItem(doc, open.kind, open.id)) setContentSelection({ kind: open.kind, id: null });
      const editing = editingComponent();
      if (editing && !isComponent(doc.nodes[editing])) setEditingComponent(null);
      clearFields();
    },
    /** After another document was opened in place of this one: its first page, and nothing selected. */
    reset(doc: SiteDocument) {
      setActivePageId(firstPage(doc));
      setSelectedNodeId(null);
      setEditingComponent(null);
      setContentSelection(null);
    },
  };
}
