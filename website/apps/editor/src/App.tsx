import { For, Show, createMemo, createSignal } from 'solid-js';
import {
  addNodeToParent,
  createEmptyDocument,
  createAndValidateDocument,
  parseDocument,
  serializeDocument,
  type Node,
  type Page,
  type NodeType,
  type SiteDocument,
} from '@portfolio-blog/document';
import { bundleAssets, createZip, fetchAssetLoader, publishSite, type PublishResult } from '@portfolio-blog/publisher';
import { renderPage } from '@portfolio-blog/renderer';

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
  // The look lives in each node's `style` (token names like "serif" or "xxl", or literals), so the
  // canvas and a published page are rendered from the same data by the same renderer.
  const nodes: Node[] = [
    { id: 'hero', type: 'section', parentId: 'home', order: 0, properties: { label: 'Hero' },
      style: { padding: '0 xxl xxl' } },
    { id: 'eyebrow', type: 'text', parentId: 'hero', order: 0,
      properties: { text: 'Independent designer & developer' },
      style: { marginTop: 76, color: '#77766f', fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'name', type: 'heading', parentId: 'hero', order: 1, properties: { text: 'Avery Stone', level: 1 },
      style: { marginTop: 14, maxWidth: 650, fontFamily: 'serif', fontSize: 72, lineHeight: 0.93, letterSpacing: '-.055em', fontWeight: 500 } },
    { id: 'intro', type: 'text', parentId: 'hero', order: 2,
      properties: { text: 'I design expressive digital products with sharp visual systems and thoughtful motion.' },
      style: { marginTop: 30, maxWidth: 470, color: '#57574f', fontSize: 'lg', lineHeight: 1.55 } },
    { id: 'project', type: 'container', parentId: 'hero', order: 3, properties: { label: 'Selected work' },
      style: { marginTop: 58 } },
    { id: 'project-label', type: 'text', parentId: 'project', order: 0, properties: { text: 'Selected work' },
      style: { marginBottom: 13, fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'project-card', type: 'container', parentId: 'project', order: 1, properties: { label: 'Project card' },
      style: { height: 250, display: 'grid', alignContent: 'end', gap: 8, padding: 24, background: '#1d1d1b', color: '#fff' } },
    { id: 'project-index', type: 'text', parentId: 'project-card', order: 0, properties: { text: '01' },
      style: { color: '#aaa99f', fontSize: 11 } },
    { id: 'project-title', type: 'heading', parentId: 'project-card', order: 1,
      properties: { text: 'Brand System', level: 3 },
      style: { fontFamily: 'serif', fontSize: 34, fontWeight: 400 } },
  ];
  for (const node of nodes) document.nodes[node.id] = node;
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
  const [publishReport, setPublishReport] = createSignal<PublishResult | null>(null);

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

  // The canvas shows exactly what the shared renderer produces. Breakpoints are measured against the
  // preview frame (a container), not the browser window, so the Tablet and Mobile buttons really
  // exercise the responsive layout.
  const rendered = createMemo(() =>
    renderPage(document(), activePageId(), { responsive: 'container', rootSelector: '.page-preview' }),
  );
  const selectionCss = createMemo(() => {
    const id = selectedNodeId();
    return id
      ? `.page-preview [data-node-id="${CSS.escape(id)}"] { outline: 2px solid #ff5a36; outline-offset: 1px; }`
      : '';
  });

  // One handler on the frame: a click selects the innermost node under it, or clears the selection
  // when it lands on the frame itself (the editor's own header, or empty space).
  function selectFromCanvas(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    setSelectedNodeId(event.target.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null);
  }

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
    const properties = type === 'heading'
      ? { text: 'New heading' }
      : type === 'text'
        ? { text: 'Add some text...' }
        : { label: `New ${type}` };
    // The helper orders the node among its siblings under the active page.
    const { document: next, node } = addNodeToParent(document(), activePageId(), type, properties);
    commit(next);
    setSelectedNodeId(node.id);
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

  function updateNodeProperty(key: string, input: string) {
    const node = selectedNode();
    if (!node) return;
    // Every input here produces a string, but the renderer reads some properties as numbers (a
    // heading's `level`). Keep a numeric property numeric, and ignore text that is not a number yet.
    let value: unknown = input;
    if (typeof node.properties?.[key] === 'number') {
      const parsed = Number(input);
      if (input.trim() === '' || !Number.isFinite(parsed)) return;
      value = parsed;
    }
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

  /** Hands `blob` to the browser as a download. `document` is the SiteDocument signal here, so reach the DOM via globalThis. */
  function download(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const anchor = globalThis.document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function exportDocument() {
    const json = serializeDocument(document());
    if (!json) return;
    download(new Blob([json], { type: 'application/json' }), 'portfolio-document.json');
  }

  const [publishing, setPublishing] = createSignal(false);

  /**
   * Builds the site, then fetches the local images and models it uses, relative to the editor's own address
   * (so `img/a.png` is served from `apps/editor/public/img/a.png`), so the zip is a complete site.
   */
  async function publish() {
    if (publishing()) return;
    setPublishing(true);
    setStatus('Publishing…');
    try {
      const result = await bundleAssets(publishSite(document()), fetchAssetLoader((url) => fetch(url)));
      setPublishReport(result);
      const assets = result.assets.length > 0 ? ` and ${result.assets.length} asset(s)` : '';
      setStatus(result.ok ? `Published ${result.pages.length} page(s)${assets}` : 'Publish failed');
    } finally {
      setPublishing(false);
    }
  }

  function downloadSite() {
    const result = publishReport();
    if (!result?.ok) return;
    download(new Blob([new Uint8Array(createZip(result.files, { folder: 'site' }))], { type: 'application/zip' }), 'site.zip');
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
          <button class="button primary" onClick={() => void publish()} disabled={publishing()}>Publish</button>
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
            onClick={selectFromCanvas}
          >
            <style>{rendered().css}</style>
            <style>{selectionCss()}</style>
            <Show when={activePage()} fallback={<div class="empty-copy">Create a page to begin.</div>}>
              <header class="preview-nav">
                <strong>{activePage()?.title}</strong>
                <nav><span>Work</span><span>About</span><span>Contact</span></nav>
              </header>
              {/* The renderer escapes everything it takes from the document, so its HTML is safe to insert. */}
              <div class="page-content" innerHTML={rendered().html} />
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
      <Show when={publishReport()}>
        {(report) => (
          <div class="modal-backdrop" onMouseDown={() => setPublishReport(null)}>
            <div class="modal" role="dialog" aria-label="Publish report" onMouseDown={(event) => event.stopPropagation()}>
              <div class="modal-heading">
                <h2>{report().ok ? 'Ready to publish' : 'Cannot publish'}</h2>
                <button class="icon-button" aria-label="Close" onClick={() => setPublishReport(null)}>×</button>
              </div>
              <div class="publish-body">
                <Show when={report().errors.length > 0}>
                  <ul class="issues errors" data-testid="publish-errors">
                    <For each={report().errors}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                  <p class="publish-note">Nothing was published. Fix these and try again.</p>
                </Show>
                <Show when={report().ok}>
                  <ul class="published-files" data-testid="publish-files">
                    <For each={report().files}>{(file) => <li><code>{file.path}</code></li>}</For>
                  </ul>
                </Show>
                <Show when={report().warnings.length > 0}>
                  <ul class="issues warnings" data-testid="publish-warnings">
                    <For each={report().warnings}>{(issue) => <li>{issue.message}</li>}</For>
                  </ul>
                </Show>
              </div>
              <div class="modal-actions">
                <button class="button ghost" onClick={() => setPublishReport(null)}>Close</button>
                <Show when={report().ok}>
                  <button class="button primary" onClick={downloadSite}>Download site.zip</button>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
    </main>
  );
}
