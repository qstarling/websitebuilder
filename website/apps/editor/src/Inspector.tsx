/**
 * The Properties panel for the page canvas: the active page's settings when nothing is selected,
 * the component being edited, or the selected element (its actions, behaviour, layout, style,
 * image and text). The edits are in `inspector-state.ts`; changes to the tree that also move the
 * selection (duplicate, delete, detach...) are the editor's, passed in as `api`.
 */

import { For, Show, createUniqueId, type Accessor } from 'solid-js';
import type { Node, Page, SiteDocument, ValidationIssue } from '@portfolio-blog/document';
import type { Frame } from '@portfolio-blog/layout';
import { AssetPanel } from './AssetPanel';
import type { AssetState } from './asset-state';
import type { SolverStatus } from './canvas-state';
import { componentName, instanceTarget, instancesOf, isComponent } from './components';
import type { CommitCheck, ContentEditorApi } from './ContentEditor';
import { editablePropertyKeys } from './editor-state';
import type { FieldErrorState } from './field-errors';
import { ImageField } from './image-picking';
import { HIDDEN_PROPERTIES, kindLabel, layoutUnavailableNote, propertyField, typeIcon, type InspectorEdits } from './inspector-state';
import { PanelBoundary } from './crash';
import { OnDemandPanel, onDemand } from './on-demand';
import { LEAF_TYPES, clearRects, flowAt, rectAt, setFlowEnabled, type FlowRule } from './layout-editing';
import { StylePanel } from './StylePanel';
import { VectorPanel } from './VectorPanel';
import type { VectorEditor } from './vector-state';
import { LOCKED_COPY, holdsLockedBlock, siblingIndex } from './tree-editing';

/** The Animation section, fetched the first time an element is selected. */
const animationPanel = onDemand(() => import('./AnimationPanel').then((module) => module.AnimationPanel), 'The animation tools');

/** The 3D scene panel, with the 3D view: three.js loads only when a 3D element is selected. */
const scenePanel = onDemand(() => import('./ScenePanel').then((module) => module.default), 'The 3D scene tools');

/** A locked block's section, with its dialog: the puzzle code loads only when a locked block is selected. */
const lockSection = onDemand(() => import('./LockDialog').then((module) => module.LockSection), 'The locked content tools');

/** What the 3D scene panel needs from the editor besides the rest of the inspector's API. */
export interface SceneHost {
  /** Applies an edit; returns why it was refused, or an empty list. */
  tryCommit(next: SiteDocument): ValidationIssue[];
  setStatus(status: string): void;
  /** The 3D view opened or closed: the editor's own shortcuts wait while it is open. */
  dialogChanged(open: boolean): void;
  undo(): void;
  redo(): void;
}

export interface InspectorApi {
  document: Accessor<SiteDocument>;
  fields: FieldErrorState;
  edits: InspectorEdits;
  /** What the Style panel uses to read and change the document. */
  contentApi: ContentEditorApi;
  assets: AssetState;
  commit(next: SiteDocument, options?: { group?: string; check?: CommitCheck }): boolean;

  activePage: Accessor<Page | undefined>;
  activePageId: Accessor<string>;
  pageCount: Accessor<number>;
  deleteActivePage(): void;

  editingComponent: Accessor<string | null>;
  editComponent(id: string): void;
  stopEditingComponent(): void;
  deleteEditedComponent(): void;

  /** The canvas frame's width and the breakpoint it falls in. */
  frameWidth: Accessor<number>;
  breakpointName: Accessor<string>;
  /** Where the solver placed the selected element, when it is laid out on this page. */
  selectedFrame: Accessor<Frame | null>;
  /** Whether the layout solver has loaded, which `selectedFrame` waits for. */
  solverStatus: Accessor<SolverStatus>;
  positionFreely(): void;
  moveSelected(delta: number): void;
  duplicateSelected(): void;
  makeSelectedComponent(): void;
  detachSelected(): void;
  deleteSelectedNode(): void;
  /** Shows the Theme panel in place of the properties. */
  openTheme(): void;
  /** Shows the Site panel (the header, footer and navigation links) in place of the properties. */
  openSite(): void;
  vector: VectorEditor;
  scene: SceneHost;
}

/** The active page's title, route and theme, shown when nothing is selected. */
export function PageProperties(props: { api: InspectorApi }) {
  const { api } = props;
  const { FieldError } = api.fields;
  const field = (name: string) => `page:${api.activePageId()}:${name}`;
  return (
    <>
      <div class="property-section">
        <label>Page title
          <input
            value={api.activePage()?.title ?? ''}
            aria-invalid={api.fields.isInvalid(field('title'))}
            onInput={(event) => api.edits.updatePage('title', event.currentTarget.value)}
            onChange={(event) => api.fields.revertIfInvalid(field('title'), event.currentTarget, api.activePage()?.title ?? '')}
          />
          <FieldError field={field('title')} />
        </label>
        <label>Route
          <input
            value={api.activePage()?.route ?? ''}
            aria-invalid={api.fields.isInvalid(field('route'))}
            onInput={(event) => api.edits.updatePage('route', event.currentTarget.value)}
            onChange={(event) => api.fields.revertIfInvalid(field('route'), event.currentTarget, api.activePage()?.route ?? '')}
          />
          <FieldError field={field('route')} />
        </label>
        <label>Description <small>For search results and link previews; the site's description when empty</small>
          <textarea
            name="page-description"
            rows={3}
            value={api.activePage()?.description ?? ''}
            aria-invalid={api.fields.isInvalid(field('description'))}
            onInput={(event) => api.edits.updatePage('description', event.currentTarget.value)}
            onChange={(event) => api.fields.revertIfInvalid(field('description'), event.currentTarget, api.activePage()?.description ?? '')}
          />
          <FieldError field={field('description')} />
        </label>
        <ImageField
          legend="Share image"
          name="page-image"
          document={api.document}
          assets={api.assets}
          value={api.activePage()?.image}
          note="Shown when a link to this page is shared; the site's share image when there is none. At least 1200 pixels wide works best."
          onChange={(asset) => api.edits.setPageImage(asset)}
        />
        <label class="checkbox">
          <input type="checkbox" checked={api.activePage()?.layout !== 'bare'} onChange={(event) => api.edits.setPageChrome(event.currentTarget.checked)} />
          Show the site header and footer on this page
        </label>
      </div>
      <div class="property-section">
        <h3>Theme</h3>
        <p class="layout-note">Colors, fonts, spacing, corner radius and shadows for the whole site.</p>
        <button class="button small" onClick={api.openTheme}>Edit theme</button>
      </div>
      <button
        class="button danger"
        disabled={api.pageCount() === 1}
        title={api.pageCount() === 1 ? 'A site needs at least one page' : undefined}
        onClick={api.deleteActivePage}
      >Delete page</button>
    </>
  );
}

/** The component being edited: its name, where it is used, and deleting it. */
export function ComponentProperties(props: { api: InspectorApi; id: string }) {
  const { api } = props;
  const { FieldError } = api.fields;
  const field = () => `component:${props.id}:name`;
  const uses = () => instancesOf(api.document(), props.id).length;
  return (
    <>
      <div class="property-section">
        <h3>Component</h3>
        <label>Name
          <input
            name="component-name"
            value={componentName(api.document().nodes[props.id])}
            aria-invalid={api.fields.isInvalid(field())}
            onInput={(event) => api.edits.renameComponent(props.id, event.currentTarget.value)}
          />
          <FieldError field={field()} />
        </label>
        <p class="layout-note">
          {uses() === 0 ? 'Not used anywhere yet.' : `Used ${uses()} ${uses() === 1 ? 'time' : 'times'}.`} Select an element below to edit it; every instance follows.
        </p>
        <button class="button small" onClick={api.stopEditingComponent}>Done editing</button>
      </div>
      <button
        class="button danger"
        disabled={uses() > 0}
        title={uses() > 0 ? 'Detach or delete its instances first' : undefined}
        onClick={api.deleteEditedComponent}
      >Delete component</button>
      <Show when={uses() > 0}><p class="layout-note danger-note">To delete it, detach or delete its instances first.</p></Show>
    </>
  );
}

/** The selected element. */
export function ElementProperties(props: { api: InspectorApi; node: Node }) {
  const { api } = props;
  const { edits } = api;
  const { FieldError } = api.fields;
  const node = () => props.node;
  const isEditedComponent = () => node().id === api.editingComponent();
  // A locked block's copy could never be opened (its key is bound to its id), so what would copy one is off, saying why.
  const noCopy = createUniqueId();
  const copiesLocked = () => holdsLockedBlock(api.document(), node().id);
  const targetLocked = (target: string) => holdsLockedBlock(api.document(), target);
  return (
    <>
      <div class="selected-summary">
        <span class="selected-icon">{typeIcon(node())}</span>
        <div>
          <strong>{kindLabel(node())}</strong>
          <small>{node().id}</small>
        </div>
      </div>
      <Show when={!isEditedComponent()}>
        <div class="property-section element-actions">
          <button class="button small ghost" aria-label="Move up" title="Move up" disabled={siblingIndex(api.document(), node().id).index <= 0} onClick={() => api.moveSelected(-1)}>↑</button>
          <button class="button small ghost" aria-label="Move down" title="Move down" disabled={siblingIndex(api.document(), node().id).index >= siblingIndex(api.document(), node().id).count - 1} onClick={() => api.moveSelected(1)}>↓</button>
          <button class="button small ghost" title="Duplicate (Ctrl+D)" disabled={copiesLocked()} aria-describedby={copiesLocked() ? noCopy : undefined} onClick={api.duplicateSelected}>Duplicate</button>
          <Show when={node().type !== 'component'}>
            <button class="button small ghost" title="Reuse this element: it becomes a component, and this one an instance of it" onClick={api.makeSelectedComponent}>Make component</button>
          </Show>
          <Show when={copiesLocked()}><p id={noCopy} class="layout-note">Duplicate is off: this contains {LOCKED_COPY}</p></Show>
        </div>
      </Show>
      <Show when={instanceTarget(node())}>
        {(target) => (
          <div class="property-section">
            <h3>Instance</h3>
            <Show when={isComponent(api.document().nodes[target()])} fallback={<p class="layout-note">The component it shows was deleted, so it is empty.</p>}>
              <p class="layout-note">Shows <strong>{componentName(api.document().nodes[target()])}</strong>. Edit the component to change every instance, or detach this one to edit it on its own.</p>
              <button class="button small" onClick={() => api.editComponent(target())}>Edit component</button>{' '}
              <button class="button small ghost" disabled={targetLocked(target())} aria-describedby={targetLocked(target()) ? `${noCopy}-detach` : undefined} onClick={api.detachSelected}>Detach</button>
              <Show when={targetLocked(target())}><p id={`${noCopy}-detach`} class="layout-note">Detach is off: the component contains {LOCKED_COPY}</p></Show>
            </Show>
          </div>
        )}
      </Show>
      <Show when={node().type === 'nav'}>
        <div class="property-section">
          <h3>Navigation</h3>
          <p class="layout-note">Shows the site's navigation links.</p>
          <button class="button small" onClick={api.openSite}>Edit links</button>
        </div>
      </Show>
      <Show when={node().type === 'locked'}>
        <OnDemandPanel component={lockSection} props={{ host: api, get node() { return node(); } }} what="locked content tools" />
      </Show>
      <Show when={node().type === 'interactive'}>
        <div class="property-section">
          <h3>Behaviour</h3>
          <label>Kind
            <select name="kind" value={String(node().properties?.kind ?? '')} onChange={(event) => edits.setNodeProperties({ kind: event.currentTarget.value })}>
              <option value="link">Link block: the whole element is one link</option>
              <option value="disclosure">Disclosure: a summary that opens to show the content</option>
            </select>
          </label>
          <Show when={node().properties?.kind === 'link'}>
            <label class="checkbox">
              <input type="checkbox" checked={node().properties?.newTab === true} onChange={(event) => edits.setNodeProperties({ newTab: event.currentTarget.checked })} />
              Open in a new tab
            </label>
          </Show>
          <Show when={node().properties?.kind === 'disclosure'}>
            <label class="checkbox">
              <input type="checkbox" checked={node().properties?.open === true} onChange={(event) => edits.setNodeProperties({ open: event.currentTarget.checked })} />
              Open when the page loads
            </label>
          </Show>
          <p class="layout-note">Add elements inside it by selecting it and using the Add buttons.</p>
        </div>
      </Show>
      <Show when={!isEditedComponent()} fallback={
        <div class="property-section"><p class="layout-note">A component has no position of its own: each instance is placed where it is used.</p></div>
      }>
        <LayoutSection api={api} node={node()} />
      </Show>
      <PanelBoundary name="style panel">
        <StylePanel
          api={api.contentApi}
          node={node()}
          width={api.frameWidth()}
          flowContainer={!LEAF_TYPES.has(node().type) && (node().flow ?? []).length > 0}
        />
      </PanelBoundary>
      <Show when={node().type === 'image'}>
        <PanelBoundary name="image panel">
          <AssetPanel assets={api.assets} node={node()} document={api.document} setDecorative={(decorative) => edits.setNodeProperties({ decorative })} />
        </PanelBoundary>
      </Show>
      <Show when={node().type === 'vector'}>
        <PanelBoundary name="vector panel">
          <VectorPanel api={api.contentApi} edits={api.edits} fields={api.fields} node={node()} vector={api.vector} />
        </PanelBoundary>
      </Show>
      <Show when={node().type === 'model3d'}>
        <OnDemandPanel component={scenePanel} props={{ api, get node() { return node(); } }} what="3D scene tools" />
      </Show>
      <OnDemandPanel component={animationPanel} props={{ api: api.contentApi, get node() { return node(); } }} what="animation tools" />
      <div class="property-section">
        <h3>Content</h3>
        {/* Keyed by property name (a string compares by value), so typing re-renders the value but keeps the same
            input, and focus, in place. A navigation's label (its name for screen readers) is offered before it has one. */}
        <For each={editablePropertyKeys(node().type === 'nav' ? { label: '', ...node().properties } : node().properties).filter((key) => !HIDDEN_PROPERTIES.has(`${node().type}.${key}`))} fallback={<p class="layout-note">No text properties to edit.</p>}>
          {(key) => {
            const field = () => propertyField(node().id, key);
            const saved = () => String(node().properties?.[key] ?? '');
            return (
              <label>{key}
                <input
                  name={key}
                  value={saved()}
                  aria-invalid={api.fields.isInvalid(field())}
                  onInput={(event) => edits.updateNodeProperty(key, event.currentTarget.value)}
                  onChange={(event) => api.fields.revertIfInvalid(field(), event.currentTarget, saved())}
                />
                <FieldError field={field()} />
              </label>
            );
          }}
        </For>
      </div>
      <Show when={!isEditedComponent()}>
        <button class="button danger" title="Delete (Del)" onClick={api.deleteSelectedNode}>Delete element</button>
      </Show>
    </>
  );
}

/** Where the selected element is placed: its rect at this breakpoint, and the flow layout of its children. */
function LayoutSection(props: { api: InspectorApi; node: Node }) {
  const { api } = props;
  const { edits } = api;
  const { FieldError } = api.fields;
  const node = () => props.node;
  return (
    <div class="property-section layout-section">
      <h3>Layout <small>Editing {api.breakpointName()} · {api.frameWidth()}px</small></h3>
      <Show when={api.selectedFrame()} fallback={<p class="layout-note">{layoutUnavailableNote(api.solverStatus())}</p>}>
        {(frame) => {
          const rect = () => rectAt(node(), api.frameWidth());
          const flow = () => flowAt(node(), api.frameWidth());
          const isLeaf = () => LEAF_TYPES.has(node().type);
          return (
            <>
              <p class="layout-note">
                {frame().placement === 'absolute'
                  ? 'Positioned in its parent. Drag it on the canvas; hold Alt to turn off snapping.'
                  : frame().placement === 'flow'
                    ? 'Placed by its parent’s flow layout.'
                    : 'In normal flow: placed by its style and content.'}
              </p>
              <Show when={rect()} fallback={
                <button class="button small" onClick={api.positionFreely}>
                  {frame().placement === 'flow' ? 'Set a fixed size' : 'Position freely'}
                </button>
              }>
                {(r) => (
                  <>
                    <div class="field-grid">
                      <Show when={frame().placement !== 'flow'}>
                        <label>X<input type="number" value={r().x} onChange={edits.numberChange('layout:x', () => r().x, -Infinity, (x) => edits.rectEdit({ x }))} /></label>
                        <label>Y<input type="number" value={r().y} onChange={edits.numberChange('layout:y', () => r().y, -Infinity, (y) => edits.rectEdit({ y }))} /></label>
                      </Show>
                      <label>W<input type="number" min="0" value={r().width} onChange={edits.numberChange('layout:width', () => r().width, 0, (width) => edits.rectEdit({ width }))} /></label>
                      <label>H<input type="number" min="0" value={r().height} onChange={edits.numberChange('layout:height', () => r().height, 0, (height) => edits.rectEdit({ height }))} /></label>
                    </div>
                    <FieldError field="layout:" prefix />
                    <button class="button small ghost" onClick={() => api.commit(clearRects(api.document(), node().id), { check: { node: node().id } })}>Clear position</button>
                  </>
                )}
              </Show>
              <Show when={!isLeaf()}>
                <label class="checkbox">
                  <input type="checkbox" checked={(node().flow ?? []).length > 0} onChange={(e) => api.commit(setFlowEnabled(api.document(), node().id, e.currentTarget.checked), { check: { node: node().id } })} />
                  Flow layout for children
                </label>
                <Show when={flow()}>
                  {(rule) => (
                    <div class="field-grid">
                      <label>Direction
                        <select value={rule().direction} onChange={(e) => edits.editFlow({ direction: e.currentTarget.value as FlowRule['direction'] })}>
                          <option value="column">Column</option>
                          <option value="row">Row</option>
                        </select>
                      </label>
                      <label>Wrap
                        <select value={rule().wrap ? 'wrap' : 'nowrap'} onChange={(e) => edits.editFlow({ wrap: e.currentTarget.value === 'wrap' })}>
                          <option value="nowrap">No wrap</option>
                          <option value="wrap">Wrap</option>
                        </select>
                      </label>
                      <label>Gap<input type="number" min="0" value={rule().gap ?? 0} onChange={edits.numberChange('flow:gap', () => rule().gap ?? 0, 0, (gap) => edits.flowEdit({ gap }))} /></label>
                      <label>Padding<input type="number" min="0" value={rule().padding ?? 0} onChange={edits.numberChange('flow:padding', () => rule().padding ?? 0, 0, (padding) => edits.flowEdit({ padding }))} /></label>
                      <label>Align
                        <select value={rule().align ?? 'stretch'} onChange={(e) => edits.editFlow({ align: e.currentTarget.value as FlowRule['align'] })}>
                          <option value="stretch">Stretch</option>
                          <option value="start">Start</option>
                          <option value="center">Center</option>
                          <option value="end">End</option>
                        </select>
                      </label>
                      <label>Justify
                        <select value={rule().justify ?? 'start'} onChange={(e) => edits.editFlow({ justify: e.currentTarget.value as FlowRule['justify'] })}>
                          <option value="start">Start</option>
                          <option value="center">Center</option>
                          <option value="end">End</option>
                          <option value="space-between">Space between</option>
                        </select>
                      </label>
                    </div>
                  )}
                </Show>
                <FieldError field="flow:" prefix />
              </Show>
            </>
          );
        }}
      </Show>
    </div>
  );
}
