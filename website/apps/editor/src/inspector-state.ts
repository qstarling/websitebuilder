/**
 * The edits the Properties panel (`Inspector.tsx`) makes to the selected element, the active page
 * and the component being edited (the theme has its own panel, `ThemeEditor.tsx`), and how elements are named and marked in the panel and the
 * Layers list. Each edit goes through the editor's commit path, so it is validated, undoable and saved.
 */

import type { Accessor } from 'solid-js';
import type { AssetRef, Node, Page, SiteDocument } from '@portfolio-blog/document';
import type { SolverStatus } from './canvas-state';
import type { CommitCheck } from './ContentEditor';
import { componentName, instanceTarget } from './components';
import { swapAsset } from './content-editing';
import { parsePropertyInput } from './editor-state';
import { REVERTED_MESSAGE, type FieldErrorState } from './field-errors';
import { patchFlow, patchRect, type FlowRule, type Rect } from './layout-editing';
import type { VectorStatus } from './vector-state';

/** Properties edited by their own control (or not at all), not as a text field in Content. */
export const HIDDEN_PROPERTIES = new Set(['interactive.kind', 'component.component', 'image.assetId', 'vector.viewBox', 'vector.label', 'model3d.sceneId', 'model3d.label']);

/** Starting properties for each interactive kind, filled in when the kind is switched to. */
const KIND_DEFAULTS: Record<string, Record<string, unknown>> = {
  link: { href: '/' },
  disclosure: { summary: 'Details' },
};

/** A short glyph for a node type in the Layers list and the Properties header. */
export function typeIcon(node: Node): string {
  switch (node.type) {
    case 'heading': return 'H';
    case 'text': return 'T';
    case 'image': return '▨';
    case 'button': return '▭';
    case 'component': return '◇';
    case 'vector': return '✎';
    case 'model3d': return '◈';
    case 'nav': return '☰';
    case 'locked': return '⚿';
    case 'interactive': return node.properties?.kind === 'disclosure' ? '▸' : '↗';
    default: return '□';
  }
}

/** What an element is called in the Layers list. */
export function layerName(doc: SiteDocument, node: Node): string {
  const target = instanceTarget(node);
  if (target !== null) return componentName(doc.nodes[target]);
  const props = node.properties ?? {};
  for (const key of ['label', 'text', 'summary', 'alt'] as const) {
    const value = props[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return node.type === 'nav' ? 'Navigation' : node.type;
}

/**
 * What the Layout section says when the selected element has no frame: the solver is still loading
 * (it is fetched on its own after the editor starts), failed to load, or did not place the element.
 */
export function layoutUnavailableNote(status: SolverStatus): string {
  if (status === 'loading') return 'Loading layout tools…';
  if (status === 'failed') return 'Layout tools could not load, so elements cannot be positioned or dragged. Reload the page to try again.';
  return 'Not laid out on this page.';
}

/** What the Vector section says while the vector tools (loaded on their own, when first needed) cannot be used. */
export function vectorUnavailableNote(status: VectorStatus): string {
  if (status === 'failed') return 'Vector tools could not load, so shapes cannot be drawn or edited on the canvas. The fields below still work. Reload the page to try again.';
  return status === 'ready' ? '' : 'Loading vector tools…';
}

/** What the Properties panel calls the selected element. */
export function kindLabel(node: Node): string {
  if (node.type === 'component') return 'Component instance';
  if (node.type === 'model3d') return '3D model';
  if (node.type === 'nav') return 'Navigation';
  if (node.type === 'locked') return 'Locked content';
  if (node.type === 'interactive') return node.properties?.kind === 'disclosure' ? 'Disclosure' : 'Link block';
  return node.type;
}

/** The field key of a selected node's property, for its error message. */
export function propertyField(nodeId: string, key: string): string {
  return `prop:${nodeId}:${key}`;
}

/** A number from an input, or undefined while it is not one yet. */
export function numberFrom(input: string, min = -Infinity): number | undefined {
  const value = Number(input);
  return input.trim() === '' || !Number.isFinite(value) || value < min ? undefined : value;
}

export interface InspectorEditDeps {
  document: Accessor<SiteDocument>;
  activePage: Accessor<Page | undefined>;
  selectedNode: Accessor<Node | null>;
  selectedNodeId: Accessor<string | null>;
  /** The canvas frame's width, which picks the breakpoint a layout edit applies at. */
  frameWidth: Accessor<number>;
  fields: FieldErrorState;
  commit(next: SiteDocument, options?: { group?: string; check?: CommitCheck }): boolean;
  editField(field: string, next: SiteDocument | null, check?: CommitCheck, rejection?: string): boolean;
}

export type InspectorEdits = ReturnType<typeof createInspectorEdits>;

export function createInspectorEdits(deps: InspectorEditDeps) {
  const { document, selectedNode, selectedNodeId, editField } = deps;

  /** Sets the active page's title, route or description; an empty description is removed. */
  function updatePage(field: 'title' | 'route' | 'description', value: string) {
    const page = deps.activePage();
    if (!page) return;
    const { [field]: _old, ...rest } = page;
    const next = field === 'description' && value.trim() === '' ? rest : { ...rest, [field]: value };
    editField(`page:${page.id}:${field}`, { ...document(), pages: { ...document().pages, [page.id]: next as Page } });
  }

  /** Sets (or with `undefined` removes) the active page's share image, removing the old image if nothing else uses it. */
  function setPageImage(asset: AssetRef | undefined) {
    const page = deps.activePage();
    if (!page) return;
    const { image: previous, ...rest } = page;
    const next = asset === undefined ? rest : { ...rest, image: asset.id };
    deps.commit(swapAsset({ ...document(), pages: { ...document().pages, [page.id]: next } }, asset, previous));
  }

  /** Shows the site header and footer on the active page, or makes it bare. */
  function setPageChrome(shown: boolean) {
    const page = deps.activePage();
    if (!page) return;
    const { layout: _layout, ...rest } = page;
    deps.commit({ ...document(), pages: { ...document().pages, [page.id]: shown ? rest : { ...rest, layout: 'bare' } } });
  }

  function renameComponent(id: string, name: string) {
    const component = document().nodes[id];
    if (!component) return;
    editField(`component:${id}:name`, {
      ...document(),
      nodes: { ...document().nodes, [id]: { ...component, properties: { ...component.properties, label: name } } },
    }, { node: id });
  }

  /** Sets a property that is not typed as text (a kind, a checkbox), adding the new kind's defaults. */
  function setNodeProperties(patch: Record<string, unknown>) {
    const node = selectedNode();
    if (!node) return;
    const kindDefaults = typeof patch.kind === 'string' ? KIND_DEFAULTS[patch.kind] ?? {} : {};
    const properties = { ...kindDefaults, ...node.properties, ...patch };
    deps.commit({ ...document(), nodes: { ...document().nodes, [node.id]: { ...node, properties } } }, { check: { node: node.id } });
  }

  function updateNodeProperty(key: string, input: string) {
    const node = selectedNode();
    if (!node) return;
    // Every input here produces a string, but the renderer reads some properties as numbers (a
    // heading's `level`): a numeric property stays numeric, and text that is not a number is rejected.
    const parsed = parsePropertyInput(node.properties?.[key], input);
    editField(propertyField(node.id, key), parsed.ok
      ? {
        ...document(),
        nodes: {
          ...document().nodes,
          [node.id]: { ...node, properties: { ...node.properties, [key]: parsed.value } },
        },
      }
      : null, { node: node.id });
  }

  function rectEdit(patch: Partial<Rect>): SiteDocument | null {
    const id = selectedNodeId();
    return id ? patchRect(document(), id, deps.frameWidth(), patch) : null;
  }

  function flowEdit(patch: Partial<Omit<FlowRule, 'breakpoint'>>): SiteDocument | null {
    const id = selectedNodeId();
    return id ? patchFlow(document(), id, deps.frameWidth(), patch) : null;
  }

  function editFlow(patch: Partial<Omit<FlowRule, 'breakpoint'>>) {
    const next = flowEdit(patch);
    const id = selectedNodeId();
    if (next && id) deps.commit(next, { check: { node: id } });
  }

  /** onChange for a selected node's number field: commits a valid number, otherwise puts the saved one back. */
  function numberChange(field: string, saved: () => number | undefined, min: number, apply: (value: number) => SiteDocument | null) {
    return (event: Event & { currentTarget: HTMLInputElement }) => {
      const input = event.currentTarget;
      const value = numberFrom(input.value, min);
      const node = selectedNodeId() ?? undefined;
      if (value !== undefined && editField(field, apply(value), node === undefined ? undefined : { node })) return;
      input.value = String(saved() ?? '');
      deps.fields.set({ field, message: REVERTED_MESSAGE });
    };
  }

  return { updatePage, setPageImage, setPageChrome, renameComponent, setNodeProperties, updateNodeProperty, rectEdit, flowEdit, editFlow, numberChange };
}
