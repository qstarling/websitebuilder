/**
 * The scene panel's shared fields: the props every section takes, a number field that reverts what the document
 * refuses, and three of them for a point or direction.
 */

import type { JSX } from 'solid-js';
import type { SiteDocument, Vec3 } from '@portfolio-blog/document';
import { REVERTED_MESSAGE } from './field-errors';
import type { InspectorApi } from './Inspector';
import { numberFrom } from './inspector-state';
import type { SceneEditor } from './scene-state';

/** What the scene's sections need: the editor, the panel's API, and how to name and edit a field. */
export interface SceneSectionProps {
  api: InspectorApi;
  scene: SceneEditor;
  sceneId: string;
}

/**
 * A number field of the scene. A value that is not a number, or that the document refuses (out of its range), is put
 * back to what is saved, with the reason beside the field.
 */
export function SceneNumber(props: {
  api: InspectorApi;
  label: string;
  name: string;
  field: string;
  value: number | undefined;
  step?: string;
  apply(value: number): SiteDocument | null;
}): JSX.Element {
  const { api } = props;
  return (
    <label>{props.label}
      <input
        type="number"
        name={props.name}
        step={props.step ?? 'any'}
        value={props.value ?? ''}
        aria-invalid={api.fields.isInvalid(props.field)}
        onChange={(event) => {
          const input = event.currentTarget;
          const value = numberFrom(input.value);
          if (value !== undefined && api.contentApi.editField(props.field, props.apply(value))) return;
          input.value = String(props.value ?? '');
          if (value === undefined) api.fields.set({ field: props.field, message: REVERTED_MESSAGE });
        }}
      />
    </label>
  );
}

/**
 * Three number fields for a point or direction; `apply` gets the whole vector with one axis changed. Each axis is a
 * field of its own (`<field>:x`…), so editing X and then Y is two undo steps; show errors with a `prefix` FieldError.
 */
export function Vec3Fields(props: { api: InspectorApi; label: string; name: string; field: string; value: Vec3; apply(value: Vec3): SiteDocument | null }) {
  const axis = (index: 0 | 1 | 2, letter: string) => (
    <SceneNumber
      api={props.api}
      label={`${props.label} ${letter}`}
      name={`${props.name}-${letter.toLowerCase()}`}
      field={`${props.field}:${letter.toLowerCase()}`}
      value={props.value[index]}
      apply={(value) => {
        const next = [...props.value] as Vec3;
        next[index] = value;
        return props.apply(next);
      }}
    />
  );
  return <div class="field-grid field-grid-3">{axis(0, 'X')}{axis(1, 'Y')}{axis(2, 'Z')}</div>;
}
