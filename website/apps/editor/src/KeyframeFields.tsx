/**
 * One keyframe of a timeline as fields: its time, the value of each property it sets, and a menu to animate another.
 * The Animation panel's timeline editor shows one per keyframe, and the Timeline dock one for the selected diamond.
 * Each edit is handed to `save` under a field name, `keyframe-<i>-<property>`, which the caller turns into its own
 * commit (the panel replays the timeline after it).
 */

import { For, Show, type JSX } from 'solid-js';
import type { SiteDocument, Timeline } from '@portfolio-blog/document';
import { keyframeValueProblem } from '@portfolio-blog/renderer';
import { parseKeyframeTime, removeKeyframe, setKeyframeTime, setKeyframeValue, startingValue, unusedProperties, type Parsed } from './animation-editing';
import type { CommitCheck, ContentEditorApi } from './ContentEditor';
import { parseStyleInput } from './style-editing';

/** Commits `next` as the edit of field `name`, or shows why it was refused. */
export type SaveEdit = (name: string, next: SiteDocument | Parsed<SiteDocument>) => boolean;

/** Commits `next` as an edit typed into `field`, or shows beside the field why the value was refused. */
export function commitField(api: ContentEditorApi, field: string, next: SiteDocument | Parsed<SiteDocument>, check?: CommitCheck): boolean {
  const parsed = 'ok' in next ? next : { ok: true as const, value: next };
  if (!parsed.ok) return api.editField(field, null, undefined, `Not saved: ${parsed.reason}.`);
  return api.editField(field, parsed.value, check);
}

export function KeyframeFields(props: { api: ContentEditorApi; timeline: Timeline; index: number; save: SaveEdit }): JSX.Element {
  const doc = () => props.api.document();
  const id = () => props.timeline.id;
  const frame = () => props.timeline.keyframes[props.index]!;
  const invalid = (name: string) => props.api.isInvalid(`timeline:${id()}:${name}`);
  function setValue(property: string, text: string) {
    const value = parseStyleInput(text);
    const problem = value === undefined ? null : keyframeValueProblem(property, value, doc().tokens);
    props.save(`keyframe-${props.index}-${property}`, problem ? { ok: false, reason: problem } : setKeyframeValue(doc(), id(), props.index, property, value));
  }
  function setTime(text: string) {
    const parsed = parseKeyframeTime(text);
    props.save(`keyframe-${props.index}-time`, parsed.ok ? setKeyframeTime(doc(), id(), props.index, parsed.value) : parsed);
  }
  return (
    <div class="keyframe">
      <div class="keyframe-heading">
        <label>Keyframe at (0–1)
          <input name={`keyframe-time-${props.index}`} type="number" min="0" max="1" step="0.05" value={frame().time} aria-invalid={invalid(`keyframe-${props.index}-time`)} onChange={(event) => setTime(event.currentTarget.value)} />
        </label>
        <button
          class="style-reset"
          aria-label={`Remove keyframe ${props.index + 1}`}
          disabled={props.timeline.keyframes.length === 1}
          onClick={() => props.save(`keyframe-${props.index}`, removeKeyframe(doc(), id(), props.index))}
        >×</button>
      </div>
      <For each={Object.entries(frame().properties)}>
        {([property, value]) => (
          <div class="keyframe-property">
            <label>{property}
              <input name={`keyframe-${props.index}-${property}`} value={String(value)} aria-invalid={invalid(`keyframe-${props.index}-${property}`)} onChange={(event) => setValue(property, event.currentTarget.value)} />
            </label>
            <button class="style-reset" aria-label={`Remove ${property}`} onClick={() => props.save(`keyframe-${props.index}-${property}`, setKeyframeValue(doc(), id(), props.index, property, undefined))}>×</button>
          </div>
        )}
      </For>
      <Show when={unusedProperties(frame()).length > 0}>
        <select
          name={`keyframe-add-${props.index}`}
          aria-label={`Animate a property at keyframe ${props.index + 1}`}
          value=""
          onChange={(event) => {
            const property = event.currentTarget.value;
            event.currentTarget.value = '';
            if (property !== '') props.save(`keyframe-${props.index}-${property}`, setKeyframeValue(doc(), id(), props.index, property, startingValue(property)));
          }}
        >
          <option value="">Animate a property…</option>
          <For each={unusedProperties(frame())}>{(property) => <option value={property}>{property}</option>}</For>
        </select>
      </Show>
    </div>
  );
}
