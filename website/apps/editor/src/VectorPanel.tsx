/**
 * The Properties panel's section for a vector: its label and viewBox, its shapes back to front, and every field of
 * the selected shape. Everything the canvas tools do can be done here too, without a pointer. Edits go through the
 * editor's commit path, so they are validated and undoable, and a run of typing in one field is one step.
 */

import { For, Show, type JSX } from 'solid-js';
import type { Node, SiteDocument, VectorShape } from '@portfolio-blog/document';
import type { ContentEditorApi } from './ContentEditor';
import { REVERTED_MESSAGE, type FieldErrorState } from './field-errors';
import { numberFrom, vectorUnavailableNote } from './inspector-state';
import {
  fitViewBoxToContent,
  removeShapes,
  reorderShape,
  round3,
  setViewBox,
  shapesOf,
  updateShape,
  viewBoxOf,
  type ViewBox,
} from './vector-editing';
import type { VectorEditor } from './vector-state';

const FILL_RULES = ['nonzero', 'evenodd'] as const;
const LINE_CAPS = ['butt', 'round', 'square'] as const;
const LINE_JOINS = ['miter', 'round', 'bevel'] as const;

const POINTS_TEXT = /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?)*\s*$/;

/** A polygon's points as `x,y x,y …`, and back; `null` for text that is not a list of points. */
export const pointsText = (points: VectorShape['points']): string => (points ?? []).map(([x, y]) => `${round3(x)},${round3(y)}`).join(' ');
export function parsePoints(text: string): [number, number][] | null {
  if (!POINTS_TEXT.test(text)) return null;
  return text.trim().split(/\s+/).map((pair) => pair.split(',').map(Number) as [number, number]);
}

export function VectorPanel(props: { api: ContentEditorApi; fields: FieldErrorState; node: Node; vector: VectorEditor }) {
  const { api, fields, vector } = props;
  const { FieldError } = fields;
  const node = () => props.node;
  const id = () => node().id;
  const field = (name: string) => `vector:${id()}:${name}`;
  const shapes = () => shapesOf(node());
  const selected = () => (vector.selection().length === 1 ? shapes().find((s) => s.id === vector.selection()[0]) ?? null : null);

  const edit = (name: string, next: SiteDocument | null, rejection?: string) => api.editField(field(name), next, { node: id() }, rejection);

  /** onChange for a number: commits a valid one, otherwise puts the saved one back and says so. */
  function numberChange(name: string, saved: () => number | undefined, min: number, apply: (value: number) => SiteDocument) {
    return (event: Event & { currentTarget: HTMLInputElement }) => {
      const value = numberFrom(event.currentTarget.value, min);
      if (value !== undefined && edit(name, apply(value))) return;
      event.currentTarget.value = String(saved() ?? '');
      fields.set({ field: field(name), message: REVERTED_MESSAGE });
    };
  }

  const viewBoxField = (key: keyof ViewBox, label: string, min = -Infinity) => (
    <label>{label}
      <input
        type="number"
        min={min === -Infinity ? undefined : min}
        value={viewBoxOf(node())[key]}
        onChange={numberChange('viewBox', () => viewBoxOf(node())[key], min, (value) => setViewBox(api.document(), id(), { ...viewBoxOf(node()), [key]: value }))}
      />
    </label>
  );

  function fit() {
    const geometry = vector.geometry();
    if (!geometry) return;
    api.commit(fitViewBoxToContent(api.document(), id(), geometry.shapeBounds(shapes()).union), { node: id() });
  }

  const restack = (shapeId: string, to: 'forward' | 'backward') => {
    const next = reorderShape(api.document(), id(), shapeId, to);
    if (next) api.commit(next, { node: id() });
  };

  return (
    <div class="property-section vector-panel">
      <h3>Vector</h3>
      <Show when={vector.status() === 'loading' || vector.status() === 'failed'}>
        <p class="layout-note">{vectorUnavailableNote(vector.status())}</p>
      </Show>
      <label>Label
        <input
          name="vector-label"
          value={String(node().properties?.label ?? '')}
          onInput={(event) => edit('label', { ...api.document(), nodes: { ...api.document().nodes, [id()]: { ...node(), properties: { ...node().properties, label: event.currentTarget.value } } } })}
        />
        <FieldError field={field('label')} />
      </label>
      <div class="field-grid">
        {viewBoxField('x', 'View X')}
        {viewBoxField('y', 'View Y')}
        {viewBoxField('width', 'View W', 0)}
        {viewBoxField('height', 'View H', 0)}
      </div>
      <FieldError field={field('viewBox')} />
      <button class="button small ghost" disabled={vector.status() !== 'ready' || shapes().length === 0} onClick={fit}>Fit to content</button>

      <h3>Shapes <small>back to front</small></h3>
      <ul class="vector-shape-list" aria-label="Shapes">
        <For each={shapes()} fallback={<li class="layout-note">No shapes yet. Pick a tool above the canvas and drag on the vector.</li>}>
          {(shape, index) => (
            <li classList={{ selected: vector.selection().includes(shape.id) }}>
              <button class="vector-shape-name" aria-pressed={vector.selection().includes(shape.id)} onClick={() => vector.select([shape.id])}>
                {shape.name || shape.type} <small>{shape.type}</small>
              </button>
              <button class="button small ghost" aria-label={`Move ${shape.name || shape.type} back`} disabled={index() === 0} onClick={() => restack(shape.id, 'backward')}>↑</button>
              <button class="button small ghost" aria-label={`Move ${shape.name || shape.type} forward`} disabled={index() === shapes().length - 1} onClick={() => restack(shape.id, 'forward')}>↓</button>
              <button class="button small ghost" aria-label={`Delete ${shape.name || shape.type}`} onClick={() => api.commit(removeShapes(api.document(), id(), [shape.id]), { node: id() })}>✕</button>
            </li>
          )}
        </For>
      </ul>

      <Show when={selected()}>
        {(shape) => <ShapeFields api={api} fields={fields} nodeId={id()} shape={shape()} vector={vector} numberChange={numberChange} edit={edit} />}
      </Show>
    </div>
  );
}

interface ShapeFieldProps {
  api: ContentEditorApi;
  fields: FieldErrorState;
  nodeId: string;
  shape: VectorShape;
  vector: VectorEditor;
  numberChange(name: string, saved: () => number | undefined, min: number, apply: (value: number) => SiteDocument): (event: Event & { currentTarget: HTMLInputElement }) => void;
  edit(name: string, next: SiteDocument | null, rejection?: string): boolean;
}

/** The selected shape's own fields: its geometry by type, its paint and how its lines end and join. */
function ShapeFields(props: ShapeFieldProps) {
  const { api, fields, vector } = props;
  const { FieldError } = fields;
  const shape = () => props.shape;
  const name = (key: string) => `${shape().id}:${key}`;
  const patch = (change: Partial<VectorShape>) => updateShape(api.document(), props.nodeId, shape().id, change);

  const number = (key: 'x' | 'y' | 'width' | 'height' | 'rx' | 'ry' | 'cx' | 'cy' | 'rotation' | 'strokeWidth', label: string, min = -Infinity): JSX.Element => (
    <label>{label}
      <input
        type="number"
        name={`shape-${key}`}
        min={min === -Infinity ? undefined : min}
        value={shape()[key] ?? ''}
        onChange={props.numberChange(name(key), () => shape()[key], min, (value) => patch({ [key]: value }))}
      />
    </label>
  );

  /** A line's end as one coordinate: `points[end][axis]`. */
  const lineEnd = (end: 0 | 1, axis: 0 | 1, label: string) => {
    const value = () => shape().points?.[end]?.[axis] ?? 0;
    return (
      <label>{label}
        <input
          type="number"
          value={value()}
          onChange={props.numberChange(name('points'), value, -Infinity, (v) => {
            const points = (shape().points ?? [[0, 0], [0, 0]]).map((p) => [...p] as [number, number]);
            while (points.length < 2) points.push([0, 0]);
            points[end]![axis] = v;
            return patch({ points });
          })}
        />
      </label>
    );
  };

  const text = (key: 'fill' | 'stroke' | 'name', label: string, placeholder: string) => (
    <label>{label}
      <input
        name={`shape-${key}`}
        value={shape()[key] ?? ''}
        placeholder={placeholder}
        aria-invalid={fields.isInvalid(`vector:${props.nodeId}:${name(key)}`)}
        onInput={(event) => props.edit(name(key), patch({ [key]: event.currentTarget.value === '' ? undefined : event.currentTarget.value }))}
      />
      <FieldError field={`vector:${props.nodeId}:${name(key)}`} />
    </label>
  );

  const choice = <K extends 'fillRule' | 'strokeLinecap' | 'strokeLinejoin'>(key: K, label: string, options: readonly NonNullable<VectorShape[K]>[]) => (
    <label>{label}
      <select name={`shape-${key}`} value={shape()[key] ?? ''} onChange={(event) => props.edit(name(key), patch({ [key]: event.currentTarget.value === '' ? undefined : event.currentTarget.value }))}>
        <option value="">Default</option>
        <For each={options}>{(option) => <option value={option}>{option}</option>}</For>
      </select>
    </label>
  );

  /** Path data is normalised when the field is left, or rejected with the reason. */
  function pathChange(event: Event & { currentTarget: HTMLTextAreaElement }) {
    const geometry = vector.geometry();
    const input = event.currentTarget;
    if (!geometry) return;
    try {
      const { d } = geometry.normalizePath(input.value);
      if (props.edit(name('d'), patch({ d }))) input.value = d;
    } catch (error) {
      fields.set({ field: `vector:${props.nodeId}:${name('d')}`, message: `Not saved: ${error instanceof Error ? error.message : String(error)}` });
      input.value = shape().d ?? '';
    }
  }

  return (
    <div class="vector-shape-fields">
      <h3>{shape().name || shape().type}</h3>
      {text('name', 'Name', shape().type)}
      <div class="field-grid">
        <Show when={shape().type === 'rect'}>
          {number('x', 'X')}{number('y', 'Y')}{number('width', 'W', 0)}{number('height', 'H', 0)}
          {number('rx', 'Corner X', 0)}{number('ry', 'Corner Y', 0)}{number('rotation', 'Rotation °')}
        </Show>
        <Show when={shape().type === 'ellipse'}>
          {number('cx', 'Centre X')}{number('cy', 'Centre Y')}{number('rx', 'Radius X', 0)}{number('ry', 'Radius Y', 0)}{number('rotation', 'Rotation °')}
        </Show>
        <Show when={shape().type === 'line'}>
          {lineEnd(0, 0, 'X1')}{lineEnd(0, 1, 'Y1')}{lineEnd(1, 0, 'X2')}{lineEnd(1, 1, 'Y2')}
        </Show>
      </div>
      <Show when={shape().type === 'polygon'}>
        <label>Points <small>x,y x,y …</small>
          <input
            name="shape-points"
            value={pointsText(shape().points)}
            onChange={(event) => {
              const points = parsePoints(event.currentTarget.value);
              if (!props.edit(name('points'), points && points.length >= 3 ? patch({ points }) : null, 'Not saved: enter at least three points as x,y separated by spaces.')) {
                event.currentTarget.value = pointsText(shape().points);
              }
            }}
          />
        </label>
      </Show>
      <Show when={shape().type === 'path'}>
        <label>Path data
          <textarea name="shape-d" rows="3" value={shape().d ?? ''} disabled={vector.status() !== 'ready'} onChange={pathChange} />
        </label>
      </Show>
      <FieldError field={`vector:${props.nodeId}:${shape().id}:`} prefix />
      <div class="field-grid">
        {text('fill', 'Fill', 'black')}
        {text('stroke', 'Stroke', 'none')}
        {number('strokeWidth', 'Stroke width', 0)}
        {choice('fillRule', 'Fill rule', FILL_RULES)}
        {choice('strokeLinecap', 'Line ends', LINE_CAPS)}
        {choice('strokeLinejoin', 'Corners', LINE_JOINS)}
      </div>
      <Show when={shape().type !== 'path'}>
        <button class="button small ghost" disabled={vector.status() !== 'ready'} onClick={() => vector.convertToPath(shape().id)}>Convert to path</button>
      </Show>
    </div>
  );
}
