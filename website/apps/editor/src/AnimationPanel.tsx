/**
 * The Animation panel: the timelines the selected element plays and what starts each one, and an editor for a
 * timeline's type, timing and keyframes. Timelines belong to the document, so one can play on many elements;
 * deleting one removes it from all of them. Every edit goes through the editor's commit path (validation, undo,
 * saving), passed in as `api`, and a value the renderer would skip is refused before it is saved. Plays, and edits
 * to a timeline, show on the canvas (see `animation-preview.ts`).
 */

import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from 'solid-js';
import {
  getAnimationReferenceIssues,
  getTimeline,
  hasTimeline,
  nodesUsingTimeline,
  removeTimeline,
  updateTimeline,
  type AnimationTrigger,
  type AnimationType,
  type Node,
  type NodeAnimation,
  type SiteDocument,
  type Timeline,
} from '@portfolio-blog/document';
import { keyframeValueProblem, parseEasing } from '@portfolio-blog/renderer';
import {
  ANIMATION_TYPES,
  EASING_SUGGESTIONS,
  TRIGGERS,
  addKeyframe,
  attachNewTimeline,
  attachTimeline,
  detachAnimation,
  listTimelines,
  parseDelay,
  parseDuration,
  parseIterations,
  parseKeyframeTime,
  removeKeyframe,
  setKeyframeTime,
  setKeyframeValue,
  setTimelineType,
  startingValue,
  timelineLabel,
  unusedProperties,
  updateNodeAnimation,
  usesPresetMotion,
  type Parsed,
} from './animation-editing';
import { playAnimation, stopAnimation } from './animation-preview';
import type { ContentEditorApi } from './ContentEditor';
import { parseStyleInput } from './style-editing';

/** What the Add menu's options carry: a timeline to play, or a type to create one of. */
const NEW_PREFIX = 'new:';
const EXISTING_PREFIX = 'existing:';

export function AnimationPanel(props: { api: ContentEditorApi; node: Node }): JSX.Element {
  const doc = () => props.api.document();
  const [editing, setEditing] = createSignal<string | null>(null);
  // Another element starts with no timeline open and nothing playing. A memo, so an edit to this element (a new
  // node object with the same id) does not count as another element.
  const nodeId = createMemo(() => props.node.id);
  createEffect(on(nodeId, () => { setEditing(null); stopAnimation(); }, { defer: true }));
  onCleanup(stopAnimation);

  const field = (name: string) => `animation:${props.node.id}:${name}`;
  const missing = () => getAnimationReferenceIssues(doc()).filter((issue) => issue.nodeId === props.node.id);

  function add(choice: string) {
    if (choice.startsWith(NEW_PREFIX)) {
      const created = attachNewTimeline(doc(), props.node.id, choice.slice(NEW_PREFIX.length) as AnimationType, 'in-view');
      if (props.api.commit(created.document, { node: props.node.id })) {
        setEditing(created.timelineId);
        playAnimation(doc(), props.node.id, created.timelineId);
      }
    } else if (choice.startsWith(EXISTING_PREFIX)) {
      const timelineId = choice.slice(EXISTING_PREFIX.length);
      if (props.api.commit(attachTimeline(doc(), props.node.id, timelineId, 'in-view'), { node: props.node.id })) playAnimation(doc(), props.node.id, timelineId);
    }
  }

  /** Commits a change to the node's `index`th animation typed into `name`, or shows why it was refused. */
  function editAnimation(name: string, index: number, parsed: Parsed<Partial<NodeAnimation>>) {
    if (!parsed.ok) return props.api.editField(field(name), null, undefined, `Not saved: ${parsed.reason}.`);
    return props.api.editField(field(name), updateNodeAnimation(doc(), props.node.id, index, parsed.value), { node: props.node.id });
  }

  return (
    <div class="property-section animation-section">
      <h3>Animation</h3>
      <For each={props.node.animations ?? []} fallback={<p class="layout-note">Not animated. Add an animation to fade, slide, scale or rotate it in.</p>}>
        {(animation, index) => (
          <div class="animation-row">
            <div class="field-grid">
              <label>Timeline
                <select
                  name={`animation-timeline-${index()}`}
                  value={animation.timelineId}
                  onChange={(event) => {
                    const timelineId = event.currentTarget.value;
                    if (editAnimation(`timeline-${index()}`, index(), { ok: true, value: { timelineId } })) playAnimation(doc(), props.node.id, timelineId);
                  }}
                >
                  <Show when={!hasTimeline(doc(), animation.timelineId)}><option value={animation.timelineId}>Missing: {animation.timelineId}</option></Show>
                  <For each={listTimelines(doc())}>{(timeline) => <option value={timeline.id}>{timelineLabel(timeline)}</option>}</For>
                </select>
              </label>
              <label>Starts
                <select
                  name={`animation-trigger-${index()}`}
                  value={animation.trigger}
                  onChange={(event) => editAnimation(`trigger-${index()}`, index(), { ok: true, value: { trigger: event.currentTarget.value as AnimationTrigger } })}
                >
                  <For each={TRIGGERS}>{(trigger) => <option value={trigger.value}>{trigger.label}</option>}</For>
                </select>
              </label>
              <label>Plays (times)
                <input
                  name={`animation-iterations-${index()}`}
                  placeholder="1"
                  value={animation.iterations === undefined ? '' : String(animation.iterations)}
                  aria-invalid={props.api.isInvalid(field(`iterations-${index()}`))}
                  onChange={(event) => {
                    const parsed = parseIterations(event.currentTarget.value);
                    editAnimation(`iterations-${index()}`, index(), parsed.ok ? { ok: true, value: { iterations: parsed.value } } : parsed);
                  }}
                />
              </label>
            </div>
            <div class="animation-actions">
              <button class="button small" disabled={!hasTimeline(doc(), animation.timelineId)} onClick={() => playAnimation(doc(), props.node.id, animation.timelineId)}>Play</button>
              <button
                class="button small ghost"
                disabled={!hasTimeline(doc(), animation.timelineId)}
                aria-pressed={editing() === animation.timelineId}
                onClick={() => setEditing(editing() === animation.timelineId ? null : animation.timelineId)}
              >Edit timeline</button>
              <button class="button small ghost" onClick={() => props.api.commit(detachAnimation(doc(), props.node.id, index()), { node: props.node.id })}>Remove</button>
            </div>
          </div>
        )}
      </For>
      <props.api.FieldError field={field('')} prefix />
      <Show when={missing().length > 0}>
        <p class="layout-note danger-note">A timeline this element plays was deleted, so that animation is skipped. Pick another timeline or remove it.</p>
      </Show>
      <label>Add animation
        <select name="animation-add" value="" onChange={(event) => { add(event.currentTarget.value); event.currentTarget.value = ''; }}>
          <option value="">Choose…</option>
          <optgroup label="New timeline">
            <For each={ANIMATION_TYPES}>{(type) => <option value={`${NEW_PREFIX}${type.value}`}>New {type.label.toLowerCase()}</option>}</For>
          </optgroup>
          <Show when={listTimelines(doc()).length > 0}>
            <optgroup label="Existing timeline">
              <For each={listTimelines(doc())}>{(timeline) => <option value={`${EXISTING_PREFIX}${timeline.id}`}>{timelineLabel(timeline)}</option>}</For>
            </optgroup>
          </Show>
        </select>
      </label>
      <Show when={editing() !== null ? getTimeline(doc(), editing()!) : undefined}>
        {(timeline) => <TimelineEditor api={props.api} node={props.node} timeline={timeline()} onDeleted={() => setEditing(null)} />}
      </Show>
    </div>
  );
}

/** One timeline's settings and keyframes. Each saved edit replays it on the selected element. */
function TimelineEditor(props: { api: ContentEditorApi; node: Node; timeline: Timeline; onDeleted(): void }): JSX.Element {
  const doc = () => props.api.document();
  const id = () => props.timeline.id;
  const field = (name: string) => `timeline:${id()}:${name}`;
  const users = () => nodesUsingTimeline(doc(), id()).length;

  /** Saves `next` for the field `name` and replays the timeline, or shows why the value was refused. */
  function save(name: string, next: SiteDocument | Parsed<SiteDocument>): boolean {
    const parsed = 'ok' in next ? next : { ok: true as const, value: next };
    if (!parsed.ok) return props.api.editField(field(name), null, undefined, `Not saved: ${parsed.reason}.`);
    const saved = props.api.editField(field(name), parsed.value);
    if (saved) playAnimation(doc(), props.node.id, id());
    return saved;
  }
  function setTiming(name: 'duration' | 'delay', parsed: Parsed<number>) {
    save(name, parsed.ok ? updateTimeline(doc(), id(), { [name]: parsed.value }) : parsed);
  }
  function setEasing(text: string) {
    const parsed = parseEasing(text);
    save('easing', parsed.ok ? updateTimeline(doc(), id(), { easing: parsed.css }) : parsed);
  }
  function setValue(index: number, property: string, text: string) {
    const value = parseStyleInput(text);
    const problem = value === undefined ? null : keyframeValueProblem(property, value, doc().tokens);
    save(`keyframe-${index}-${property}`, problem ? { ok: false, reason: problem } : setKeyframeValue(doc(), id(), index, property, value));
  }
  function deleteTimeline() {
    const timeline = id();
    if (props.api.commit(removeTimeline(doc(), timeline))) {
      stopAnimation();
      props.onDeleted();
      props.api.removed(`Timeline “${timeline}” deleted`);
    }
  }

  return (
    <div class="timeline-editor">
      <h4>Timeline <small>{id()} · used by {users()} {users() === 1 ? 'element' : 'elements'}</small></h4>
      <div class="field-grid">
        <label>Type
          <select name="timeline-type" value={props.timeline.type} onChange={(event) => save('type', setTimelineType(doc(), id(), event.currentTarget.value as AnimationType))}>
            <For each={ANIMATION_TYPES}>{(type) => <option value={type.value}>{type.label}</option>}</For>
          </select>
        </label>
        <label>Easing
          <input name="timeline-easing" list="animation-easings" value={props.timeline.easing ?? 'ease'} aria-invalid={props.api.isInvalid(field('easing'))} onChange={(event) => setEasing(event.currentTarget.value)} />
          <datalist id="animation-easings"><For each={EASING_SUGGESTIONS}>{(easing) => <option value={easing} />}</For></datalist>
        </label>
        <label>Duration (ms)
          <input name="timeline-duration" type="number" min="0" value={props.timeline.duration ?? ''} aria-invalid={props.api.isInvalid(field('duration'))} onChange={(event) => setTiming('duration', parseDuration(event.currentTarget.value))} />
        </label>
        <label>Delay (ms)
          <input name="timeline-delay" type="number" value={props.timeline.delay ?? 0} aria-invalid={props.api.isInvalid(field('delay'))} onChange={(event) => setTiming('delay', parseDelay(event.currentTarget.value))} />
        </label>
      </div>
      <props.api.FieldError field={field('')} prefix />
      <Show when={usesPresetMotion(props.timeline)}>
        <p class="layout-note">Plays the built-in {props.timeline.type} motion. Give a keyframe a property to make your own.</p>
      </Show>
      <For each={props.timeline.keyframes}>
        {(frame, index) => (
          <div class="keyframe">
            <div class="keyframe-heading">
              <label>Keyframe at (0–1)
                <input
                  name={`keyframe-time-${index()}`}
                  type="number" min="0" max="1" step="0.05"
                  value={frame.time}
                  aria-invalid={props.api.isInvalid(field(`keyframe-${index()}-time`))}
                  onChange={(event) => {
                    const parsed = parseKeyframeTime(event.currentTarget.value);
                    save(`keyframe-${index()}-time`, parsed.ok ? setKeyframeTime(doc(), id(), index(), parsed.value) : parsed);
                  }}
                />
              </label>
              <button
                class="style-reset"
                aria-label={`Remove keyframe ${index() + 1}`}
                disabled={props.timeline.keyframes.length === 1}
                onClick={() => save(`keyframe-${index()}`, removeKeyframe(doc(), id(), index()))}
              >×</button>
            </div>
            <For each={Object.entries(frame.properties)}>
              {([property, value]) => (
                <div class="keyframe-property">
                  <label>{property}
                    <input
                      name={`keyframe-${index()}-${property}`}
                      value={String(value)}
                      aria-invalid={props.api.isInvalid(field(`keyframe-${index()}-${property}`))}
                      onChange={(event) => setValue(index(), property, event.currentTarget.value)}
                    />
                  </label>
                  <button class="style-reset" aria-label={`Remove ${property}`} onClick={() => save(`keyframe-${index()}-${property}`, setKeyframeValue(doc(), id(), index(), property, undefined))}>×</button>
                </div>
              )}
            </For>
            <Show when={unusedProperties(frame).length > 0}>
              <select
                name={`keyframe-add-${index()}`}
                aria-label={`Animate a property at keyframe ${index() + 1}`}
                value=""
                onChange={(event) => {
                  const property = event.currentTarget.value;
                  event.currentTarget.value = '';
                  if (property !== '') save(`keyframe-${index()}-${property}`, setKeyframeValue(doc(), id(), index(), property, startingValue(property)));
                }}
              >
                <option value="">Animate a property…</option>
                <For each={unusedProperties(frame)}>{(property) => <option value={property}>{property}</option>}</For>
              </select>
            </Show>
          </div>
        )}
      </For>
      <div class="animation-actions">
        <button class="button small ghost" onClick={() => save('keyframes', addKeyframe(doc(), id()))}>Add keyframe</button>
        <button class="button small danger" title={`Removes it from ${users()} ${users() === 1 ? 'element' : 'elements'}`} onClick={deleteTimeline}>Delete timeline</button>
      </div>
    </div>
  );
}
