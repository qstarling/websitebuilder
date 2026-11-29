/** The left panel: pages, components, the layers of what the canvas shows, and the posts and projects lists. */

import { For, Show, createMemo, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { componentName, listComponents } from './components';
import { ContentList, type ContentEditorApi } from './ContentEditor';
import type { EditorActions } from './editor-actions';
import { layerOrder } from './editor-state';
import { layerName, typeIcon } from './inspector-state';
import type { Selection } from './selection';
import { depthBelow } from './tree-editing';

export function Sidebar(props: { document: Accessor<SiteDocument>; selection: Selection; actions: EditorActions; contentApi: ContentEditorApi }) {
  const { document, selection: sel, actions } = props;
  const components = createMemo(() => listComponents(document()));
  const visibleNodes = createMemo(() => {
    const doc = sel.viewOf(document());
    return layerOrder(doc, sel.viewRoot()).map((node) => ({ node, depth: depthBelow(doc, node.id, sel.viewRoot()) }));
  });

  return (
    <aside class="left-panel">
      <div class="panel-heading">
        <span>Pages</span>
        <button class="icon-button" aria-label="Add page" onClick={actions.addPage}>+</button>
      </div>
      <nav class="page-list">
        <For each={Object.values(document().pages)}>
          {(page) => (
            <button
              class="page-item"
              classList={{ active: !sel.editingComponent() && !sel.contentSelection() && sel.activePageId() === page.id }}
              onClick={() => { sel.openContent(null); sel.showPage(page.id); }}
            >
              <span>{page.title}</span>
              <small>{page.route}</small>
            </button>
          )}
        </For>
      </nav>
      <Show when={!sel.contentSelection()}>
        <div class="panel-heading layers-heading">
          <span>Components</span>
        </div>
        <div class="component-list">
          <For each={components()} fallback={<p class="empty-copy">Select an element and choose Make component to reuse it.</p>}>
            {(component) => (
              <div class="component-item" classList={{ active: sel.editingComponent() === component.id }}>
                <button class="component-name" title="Edit this component" onClick={() => sel.editComponent(component.id)}>
                  <span class="layer-icon">◇</span><span>{componentName(component)}</span>
                </button>
                <button
                  class="icon-button"
                  aria-label={`Insert ${componentName(component)}`}
                  title={actions.insertProblem(component.id) ?? 'Insert on the canvas'}
                  disabled={actions.insertProblem(component.id) !== null}
                  onClick={() => actions.insertComponent(component.id)}
                >+</button>
              </div>
            )}
          </For>
        </div>
        <div class="panel-heading layers-heading">
          <span>Layers</span>
        </div>
        <div class="layer-list">
          <For each={visibleNodes()}>
            {(entry) => (
              <button
                class="layer-item"
                classList={{ active: sel.selectedNodeId() === entry.node.id }}
                style={{ 'padding-left': `${entry.depth * 14}px` }}
                onClick={() => sel.setSelectedNodeId(entry.node.id)}
              >
                <span class="layer-icon">{typeIcon(entry.node)}</span>
                <span>{layerName(document(), entry.node)}</span>
              </button>
            )}
          </For>
          <Show when={visibleNodes().length === 0}>
            <p class="empty-copy">No elements on this page.</p>
          </Show>
        </div>
      </Show>
      <For each={['posts', 'projects'] as const}>
        {(kind) => (
          <ContentList kind={kind} api={props.contentApi} selection={sel.contentSelection()} onSelect={sel.openContent} onAdd={actions.addContent} />
        )}
      </For>
    </aside>
  );
}
