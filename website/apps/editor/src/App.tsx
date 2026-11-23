import { For, Show, createMemo, createSignal } from 'solid-js';
import {
  createEmptyDocument,
  createAndValidateDocument,
  parseDocument,
  serializeDocument,
  type Node,
  type Page,
  type NodeType,
  type SiteDocument,
} from '@portfolio-blog/document';

const STORAGE_KEY = 'portfolio-builder-document';
const nodeTypes: NodeType[] = ['heading', 'text', 'section', 'container', 'component', 'image', 'interactive'];

function makeStarterDocument(): SiteDocument {
  const document = createEmptyDocument();
  document.tokens.colors = {
    ...document.tokens.colors,
    primary: '#ff5a36',
    background: '#f4f1ea',
    surface: '#fffdf8',
    textPrimary: '#171717',
  };
  document.pages.home = {
    id: 'home',
    route: '/',
    title: 'Home',
  };
  document.nodes.hero = {
    id: 'hero',
    type: 'section',
    parentId: 'home',
    order: 0,
    properties: { label: 'Hero' },
  };
  document.nodes.name = {
    id: 'name',
    type: 'heading',
    parentId: 'hero',
    order: 0,
    properties: { text: 'Avery Stone', eyebrow: 'Independent designer & developer' },
  };
  document.nodes.intro = {
    id: 'intro',
    type: 'text',
    parentId: 'hero',
    order: 1,
    properties: {
      text: 'I design expressive digital products with sharp visual systems and thoughtful motion.',
    },
  };
  document.nodes.project = {
    id: 'project',
    type: 'container',
    parentId: 'hero',
    order: 2,
    properties: { label: 'Selected work', accent: '#ff5a36' },
  };
  return document;
}

function loadDocument(): SiteDocument {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = parseDocument(stored);
      if (parsed) return parsed;
    }
  } catch {
    // A browser without storage access should still get a usable starter.
  }
  return makeStarterDocument();
}

function uid(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function App() {
  const [document, setDocument] = createSignal<SiteDocument>(loadDocument());
  const [activePageId, setActivePageId] = createSignal(Object.keys(document().pages)[0] ?? '');
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal('All changes saved');
  const [previewWidth, setPreviewWidth] = createSignal<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [importOpen, setImportOpen] = createSignal(false);
  const [importJson, setImportJson] = createSignal('');

  const activePage = createMemo(() => document().pages[activePageId()]);
  const selectedNode = createMemo(() =>
    selectedNodeId() ? document().nodes[selectedNodeId()!] ?? null : null,
  );
  const visibleNodes = createMemo(() => {
    const nodes = document().nodes;
    const included = new Set<string>();
    function includeChildren(parentId: string) {
      Object.values(nodes)
        .filter((node) => node.parentId === parentId)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .forEach((node) => {
          included.add(node.id);
          includeChildren(node.id);
        });
    }
    includeChildren(activePageId());
    return Array.from(included)
      .map((id) => nodes[id])
      .filter((node): node is Node => Boolean(node));
  });

  function commit(next: SiteDocument) {
    const valid = createAndValidateDocument(next);
    if (!valid) {
      setStatus('Invalid document');
      return;
    }
    setDocument(valid);
    try {
      localStorage.setItem(STORAGE_KEY, serializeDocument(valid) ?? '');
      setStatus('All changes saved');
    } catch {
      setStatus('Saved in this session');
    }
  }

  function updatePage(patch: Partial<Page>) {
    const page = activePage();
    if (!page) return;
    commit({
      ...document(),
      pages: { ...document().pages, [page.id]: { ...page, ...patch } },
    });
  }

  function addPage() {
    const id = uid('page');
    commit({
      ...document(),
      pages: {
        ...document().pages,
        [id]: { id, route: `/${id}`, title: 'Untitled page' },
      },
    });
    setActivePageId(id);
    setSelectedNodeId(null);
  }

  function deleteActivePage() {
    if (Object.keys(document().pages).length === 1) return;
    const id = activePageId();
    const pages = { ...document().pages };
    delete pages[id];
    const descendants = new Set<string>();
    function collectDescendants(parentId: string) {
      Object.values(document().nodes).forEach((node) => {
        if (node.parentId === parentId) {
          descendants.add(node.id);
          collectDescendants(node.id);
        }
      });
    }
    collectDescendants(id);
    const nodes = Object.fromEntries(
      Object.entries(document().nodes).filter(([nodeId]) => nodeId !== id && !descendants.has(nodeId)),
    );
    commit({ ...document(), pages, nodes });
    setActivePageId(Object.keys(pages)[0]);
    setSelectedNodeId(null);
  }

  function addNode(type: NodeType) {
    const id = uid(type);
    const node: Node = {
      id,
      type,
      parentId: activePageId(),
      order: Object.keys(document().nodes).length,
      properties: type === 'heading'
        ? { text: 'New heading' }
        : type === 'text'
          ? { text: 'Add some text...' }
          : { label: `New ${type}` },
    };
    commit({ ...document(), nodes: { ...document().nodes, [id]: node } });
    setSelectedNodeId(id);
  }

  function deleteSelectedNode() {
    const id = selectedNodeId();
    if (!id) return;
    const nodes = { ...document().nodes };
    const descendants = new Set<string>();
    function collectDescendants(parentId: string) {
      Object.values(document().nodes).forEach((node) => {
        if (node.parentId === parentId) {
          descendants.add(node.id);
          collectDescendants(node.id);
        }
      });
    }
    collectDescendants(id);
    descendants.forEach((nodeId) => delete nodes[nodeId]);
    delete nodes[id];
    commit({ ...document(), nodes });
    setSelectedNodeId(null);
  }

  function updateNodeProperty(key: string, value: unknown) {
    const node = selectedNode();
    if (!node) return;
    commit({
      ...document(),
      nodes: {
        ...document().nodes,
        [node.id]: { ...node, properties: { ...node.properties, [key]: value } },
      },
    });
  }

  function updatePrimaryColor(value: string) {
    commit({
      ...document(),
      tokens: {
        ...document().tokens,
        colors: { ...document().tokens.colors, primary: value },
      },
    });
  }

  function exportDocument() {
    const json = serializeDocument(document());
    if (!json) return;
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    // `document` is the SiteDocument signal in this scope, so reach the DOM via globalThis.
    const anchor = globalThis.document.createElement('a');
    anchor.href = url;
    anchor.download = 'portfolio-document.json';
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function importDocument() {
    const parsed = parseDocument(importJson());
    if (!parsed) {
      setStatus('Import failed');
      return;
    }
    commit(parsed);
    setActivePageId(Object.keys(parsed.pages)[0] ?? '');
    setSelectedNodeId(null);
    setImportOpen(false);
    setImportJson('');
  }

  return (
    <main class="app-shell">
      <header class="topbar">
        <div class="brand"><span class="brand-mark">P</span><span>Portfolio Builder</span></div>
        <div class="status"><span class="status-dot" />{status()}</div>
        <div class="top-actions">
          <button class="button ghost" onClick={() => setImportOpen(true)}>Import</button>
          <button class="button ghost" onClick={exportDocument}>Export</button>
          <button class="button primary" onClick={() => setStatus('Published locally')}>Publish</button>
        </div>
      </header>

      <aside class="left-panel">
        <div class="panel-heading">
          <span>Pages</span>
          <button class="icon-button" aria-label="Add page" onClick={addPage}>+</button>
        </div>
        <nav class="page-list">
          <For each={Object.values(document().pages)}>
            {(page) => (
              <button
                class="page-item"
                classList={{ active: activePageId() === page.id }}
                onClick={() => { setActivePageId(page.id); setSelectedNodeId(null); }}
              >
                <span>{page.title}</span>
                <small>{page.route}</small>
              </button>
            )}
          </For>
        </nav>
        <div class="panel-heading layers-heading">
          <span>Layers</span>
        </div>
        <div class="layer-list">
          <For each={visibleNodes()}>
            {(node) => (
              <button
                class="layer-item"
                classList={{ active: selectedNodeId() === node.id }}
                onClick={() => setSelectedNodeId(node.id)}
              >
                <span class="layer-icon">{node.type === 'heading' ? 'H' : node.type === 'text' ? 'T' : '□'}</span>
                <span>{String(node.properties?.label ?? node.properties?.text ?? node.type)}</span>
              </button>
            )}
          </For>
          <Show when={visibleNodes().length === 0}>
            <p class="empty-copy">No elements on this page.</p>
          </Show>
        </div>
      </aside>

      <section class="workspace">
        <div class="canvas-toolbar">
          <div class="add-menu">
            <For each={nodeTypes.slice(0, 4)}>
              {(type) => <button onClick={() => addNode(type)}>+ {type}</button>}
            </For>
          </div>
          <div class="viewport-controls" aria-label="Preview width">
            <button classList={{ active: previewWidth() === 'desktop' }} onClick={() => setPreviewWidth('desktop')}>Desktop</button>
            <button classList={{ active: previewWidth() === 'tablet' }} onClick={() => setPreviewWidth('tablet')}>Tablet</button>
            <button classList={{ active: previewWidth() === 'mobile' }} onClick={() => setPreviewWidth('mobile')}>Mobile</button>
          </div>
        </div>
        <div class="canvas-stage">
          <article
            class="page-preview"
            classList={{ tablet: previewWidth() === 'tablet', mobile: previewWidth() === 'mobile' }}
            style={{ 'background': document().tokens.colors.background }}
          >
            <Show when={activePage()} fallback={<div class="empty-copy">Create a page to begin.</div>}>
              <header class="preview-nav">
                <strong>{activePage()?.title}</strong>
                <nav><span>Work</span><span>About</span><span>Contact</span></nav>
              </header>
              <For each={visibleNodes()}>
                {(node) => (
                  <button
                    type="button"
                    class={`canvas-node canvas-${node.type}`}
                    classList={{ selected: selectedNodeId() === node.id }}
                    onClick={() => setSelectedNodeId(node.id)}
                  >
                    <Show when={node.type === 'heading'}>
                      <span class="eyebrow">{String(node.properties?.eyebrow ?? '')}</span>
                      <h1>{String(node.properties?.text ?? 'New heading')}</h1>
                    </Show>
                    <Show when={node.type === 'text'}>
                      <p>{String(node.properties?.text ?? '')}</p>
                    </Show>
                    <Show when={node.type === 'section'}>
                      <div class="section-accent" />
                    </Show>
                    <Show when={node.type === 'container'}>
                      <span class="project-label">{String(node.properties?.label ?? 'Selected work')}</span>
                      <div class="project-card">
                        <span>01</span>
                        <strong>Brand System</strong>
                        <i />
                      </div>
                    </Show>
                    <Show when={!['heading', 'text', 'section', 'container'].includes(node.type)}>
                      <span>{String(node.properties?.label ?? node.type)}</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </article>
        </div>
      </section>

      <aside class="right-panel">
        <div class="panel-heading"><span>Properties</span></div>
        <Show when={selectedNode()} fallback={
          <>
            <div class="property-section">
              <label>Page title<input value={activePage()?.title ?? ''} onInput={(event) => updatePage({ title: event.currentTarget.value })} /></label>
              <label>Route<input value={activePage()?.route ?? ''} onInput={(event) => updatePage({ route: event.currentTarget.value })} /></label>
            </div>
            <div class="property-section">
              <h3>Theme</h3>
              <label>Primary color
                <span class="color-input"><input type="color" value={document().tokens.colors.primary} onInput={(event) => updatePrimaryColor(event.currentTarget.value)} /><code>{document().tokens.colors.primary}</code></span>
              </label>
            </div>
            <button class="button danger" onClick={deleteActivePage}>Delete page</button>
          </>
        }>
          {(node) => (
            <>
              <div class="selected-summary">
                <span class="selected-icon">{node().type === 'heading' ? 'H' : node().type === 'text' ? 'T' : '□'}</span>
                <div><strong>{node().type}</strong><small>{node().id}</small></div>
              </div>
              <div class="property-section">
                <h3>Content</h3>
                <For each={Object.entries(node().properties ?? {})}>
                  {([key, value]) => (
                    <label>{key}
                      <input
                        value={typeof value === 'string' ? value : String(value)}
                        onInput={(event) => updateNodeProperty(key, event.currentTarget.value)}
                      />
                    </label>
                  )}
                </For>
              </div>
              <button class="button danger" onClick={deleteSelectedNode}>Delete element</button>
            </>
          )}
        </Show>
      </aside>

      <Show when={importOpen()}>
        <div class="modal-backdrop" onMouseDown={() => setImportOpen(false)}>
          <div class="modal" onMouseDown={(event) => event.stopPropagation()}>
            <div class="modal-heading"><h2>Import document</h2><button class="icon-button" onClick={() => setImportOpen(false)}>×</button></div>
            <textarea value={importJson()} onInput={(event) => setImportJson(event.currentTarget.value)} placeholder="Paste a validated portfolio document JSON..." />
            <div class="modal-actions"><button class="button ghost" onClick={() => setImportOpen(false)}>Cancel</button><button class="button primary" onClick={importDocument}>Import</button></div>
          </div>
        </div>
      </Show>
    </main>
  );
}
