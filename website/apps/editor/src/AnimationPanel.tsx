/**
 * The Animation panel: the timelines the selected element plays and what starts each one, and an editor for a
 * timeline's type, timing and keyframes. Timelines belong to the document, so one can play on many elements;
 * deleting one removes it from all of them. Every edit goes through the editor's commit path (validation, undo,
 * saving), passed in as `api`, and a value the renderer would skip is refused before it is saved. Plays, and edits
 * to a timeline, show on the canvas (see `animation-playback.ts`). Each play also says what starts it (this element
 * or another, a button for a click), its extra delay, whether it plays over the element's children in turn, and for
 * a scroll play what it follows.
 */

import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from 'solid-js';
import {
  getAnimationReferenceIssues,
  getTimeline,
  hasTimeline,
  isClickSource,
  nodesUsingTimeline,
  removeTimeline,
  setPlayDelay,
  setScrollLink,
  setStagger,
  setTriggerSource,
  setNodeAnimations,
  updateTimeline,
  withTrigger,
  type AnimationTrigger,
  type AnimationType,
  type Node,
  type NodeAnimation,
  type ScrollLink,
  type SiteDocument,
  type Stagger,
  type Timeline,
} from '@portfolio-blog/document';
import { animationWarnings, keyframeValueProblem, parseEasing, type RenderWarning } from '@portfolio-blog/renderer';
import {
  ANIMATION_TYPES,
  DEFAULT_STAGGER_STEP,
  EASING_SUGGESTIONS,
  SCROLL_RANGES,
  SCROLL_SOURCES,
  STAGGER_FROM,
  TRIGGERS,
  addKeyframe,
  attachNewTimeline,
  attachTimeline,
  detachAnimation,
  canStagger,
  isFocusable,
  listTimelines,
  parseDelay,
  parseDuration,
  parseIterations,
  parseKeyframeTime,
  parsePercent,
  parsePlayDelay,
  parseStep,
  patchScrollLink,
  removeKeyframe,
  setKeyframeTime,
  setKeyframeValue,
  setTimelineType,
  startingValue,
  timelineLabel,
  treeRoot,
  triggerSources,
  unusedProperties,
  updateNodeAnimation,
  usesPresetMotion,
  type Parsed,
} from './animation-editing';
import { stopAnimation } from './animation-preview';
import { playAnimation } from './animation-playback';
import type { ContentEditorApi } from './ContentEditor';
import { layerName } from './inspector-state';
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
  const missing = () => getAnimationReferenceIssues(doc()).filter((issue) => issue.nodeId === props.node.id && issue.path.endsWith('/timelineId'));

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

  const warnings = () => animationWarnings(doc(), treeRoot(doc(), props.node.id), props.node.id).filter((warning) => !explainedInRow(warning));

  return (
    <div class="property-section animation-section">
      <h3>Animation</h3>
      <For each={props.node.animations ?? []} fallback={<p class="layout-note">Not animated. Add an animation to fade, slide, scale or rotate it in.</p>}>
        {(animation, index) => <PlayRow api={props.api} node={props.node} play={animation} index={index()} editing={editing()} onEdit={setEditing} />}
      </For>
      <props.api.FieldError field={field('')} prefix />
      <Show when={missing().length > 0}>
        <p class="layout-note danger-note">A timeline this element plays was deleted, so that animation is skipped. Pick another timeline or remove it.</p>
      </Show>
      <Show when={warnings().length > 0}>
        <ul class="layout-note animation-warnings" aria-label="Animation warnings"><For each={warnings()}>{(warning) => <li>{warning.message}</li>}</For></ul>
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

/** One play of the node: its timeline, what starts it and how, and its notes. */
function PlayRow(props: { api: ContentEditorApi; node: Node; play: NodeAnimation; index: number; editing: string | null; onEdit(timelineId: string | null): void }): JSX.Element {
  const doc = () => props.api.document();
  const field = (name: string) => `animation:${props.node.id}:${name}-${props.index}`;
  const scroll = () => props.play.trigger === 'scroll';
  const play = () => playAnimation(doc(), props.node.id, props.play.timelineId, scroll());

  /** Commits `next` for the field `name`, or shows why the value typed there was refused. */
  function edit(name: string, next: SiteDocument | Parsed<SiteDocument>): boolean {
    const parsed = 'ok' in next ? next : { ok: true as const, value: next };
    if (!parsed.ok) return props.api.editField(field(name), null, undefined, `Not saved: ${parsed.reason}.`);
    return props.api.editField(field(name), parsed.value, { node: props.node.id });
  }
  const parsedEdit = <T,>(name: string, parsed: Parsed<T>, apply: (value: T) => SiteDocument) => edit(name, mapParsed(parsed, apply));
  function setTrigger(trigger: AnimationTrigger) {
    const plays = (props.node.animations ?? []).map((each, i) => (i === props.index ? withTrigger(each, trigger) : each));
    edit('trigger', setNodeAnimations(doc(), props.node.id, plays));
  }

  return (
    <div class="animation-row">
      <div class="field-grid">
        <label>Timeline
          <select
            name={`animation-timeline-${props.index}`}
            value={props.play.timelineId}
            onChange={(event) => {
              const timelineId = event.currentTarget.value;
              if (edit('timeline', updateNodeAnimation(doc(), props.node.id, props.index, { timelineId }))) playAnimation(doc(), props.node.id, timelineId, scroll());
            }}
          >
            <Show when={!hasTimeline(doc(), props.play.timelineId)}><option value={props.play.timelineId}>Missing: {props.play.timelineId}</option></Show>
            <For each={listTimelines(doc())}>{(timeline) => <option value={timeline.id}>{timelineLabel(timeline)}</option>}</For>
          </select>
        </label>
        <label>Starts
          <select name={`animation-trigger-${props.index}`} value={props.play.trigger} onChange={(event) => setTrigger(event.currentTarget.value as AnimationTrigger)}>
            <For each={TRIGGERS}>{(trigger) => <option value={trigger.value}>{trigger.label}</option>}</For>
          </select>
        </label>
        <Show when={!scroll()}>
          <label>Plays (times)
            <input
              name={`animation-iterations-${props.index}`}
              placeholder="1"
              value={props.play.iterations === undefined ? '' : String(props.play.iterations)}
              aria-invalid={props.api.isInvalid(field('iterations'))}
              onChange={(event) => parsedEdit('iterations', parseIterations(event.currentTarget.value), (iterations) => updateNodeAnimation(doc(), props.node.id, props.index, { iterations }))}
            />
          </label>
          <label>Extra delay (ms)
            <input
              name={`animation-delay-${props.index}`}
              type="number"
              placeholder="0"
              value={props.play.delay ?? ''}
              aria-invalid={props.api.isInvalid(field('delay'))}
              onChange={(event) => parsedEdit('delay', parsePlayDelay(event.currentTarget.value), (ms) => setPlayDelay(doc(), props.node.id, props.index, ms))}
            />
          </label>
          <Show when={props.play.trigger !== 'load'}>
            <SourceField api={props.api} node={props.node} play={props.play} index={props.index} onChange={(id) => edit('source', setTriggerSource(doc(), props.node.id, props.index, id))} />
          </Show>
        </Show>
      </div>
      <Show when={!scroll() && canStagger(props.node)}>
        <StaggerFields api={props.api} play={props.play} index={props.index} field={field} edit={(name, parsed) => parsedEdit(name, parsed, (stagger) => setStagger(doc(), props.node.id, props.index, stagger))} />
      </Show>
      <Show when={scroll() && props.play.scroll}>
        {(link) => <ScrollFields api={props.api} link={link()} index={props.index} field={field} edit={(name, parsed) => parsedEdit(name, parsed, (next) => setScrollLink(doc(), props.node.id, props.index, next))} />}
      </Show>
      <PlayNotes api={props.api} node={props.node} play={props.play} index={props.index} />
      <div class="animation-actions">
        <button class="button small" disabled={!hasTimeline(doc(), props.play.timelineId)} onClick={play}>Play</button>
        <button
          class="button small ghost"
          disabled={!hasTimeline(doc(), props.play.timelineId)}
          aria-pressed={props.editing === props.play.timelineId}
          onClick={() => props.onEdit(props.editing === props.play.timelineId ? null : props.play.timelineId)}
        >Edit timeline</button>
        <button class="button small ghost" onClick={() => props.api.commit(detachAnimation(doc(), props.node.id, props.index), { node: props.node.id })}>Remove</button>
      </div>
    </div>
  );
}

/** A value parsed, then changed by `apply`; or why it could not be parsed. */
const mapParsed = <T, U>(parsed: Parsed<T>, apply: (value: T) => U): Parsed<U> => (parsed.ok ? { ok: true, value: apply(parsed.value) } : parsed);

/** Whether the play names a source node the document no longer has. */
const missingSource = (doc: SiteDocument, play: NodeAnimation) => play.triggerNodeId !== undefined && !Object.hasOwn(doc.nodes, play.triggerNodeId);

/** "Started by": this element or another, or for a click the button that toggles it. */
function SourceField(props: { api: ContentEditorApi; node: Node; play: NodeAnimation; index: number; onChange(id: string | undefined): void }): JSX.Element {
  const doc = () => props.api.document();
  const click = () => props.play.trigger === 'click';
  const selfLabel = () => (!click() ? 'This element' : isClickSource(doc(), props.node) ? 'This button' : 'Choose a button…');
  return (
    <label>{click() ? 'Button' : 'Started by'}
      <select name={`animation-source-${props.index}`} value={props.play.triggerNodeId ?? ''} onChange={(event) => props.onChange(event.currentTarget.value || undefined)}>
        <option value="">{selfLabel()}</option>
        <Show when={missingSource(doc(), props.play)}>
          <option value={props.play.triggerNodeId}>Missing: {props.play.triggerNodeId}</option>
        </Show>
        <For each={triggerSources(doc(), props.node.id, props.play.trigger)}>{(node) => <option value={node.id}>{layerName(doc(), node)}</option>}</For>
      </select>
    </label>
  );
}

/** "Play on each child in turn", with its step and the child it starts from. */
function StaggerFields(props: { api: ContentEditorApi; play: NodeAnimation; index: number; field(name: string): string; edit(name: string, parsed: Parsed<Stagger | undefined>): boolean }): JSX.Element {
  const stagger = () => props.play.stagger;
  return (
    <>
      <label class="checkbox">
        <input
          type="checkbox"
          name={`animation-stagger-${props.index}`}
          checked={stagger() !== undefined}
          onChange={(event) => props.edit('stagger', { ok: true, value: event.currentTarget.checked ? { step: DEFAULT_STAGGER_STEP } : undefined })}
        />
        Play on each child in turn
      </label>
      <Show when={stagger()}>
        {(current) => (
          <div class="field-grid">
            <label>Step (ms)
              <input
                name={`animation-step-${props.index}`}
                type="number" min="0"
                value={current().step}
                aria-invalid={props.api.isInvalid(props.field('step'))}
                onChange={(event) => props.edit('step', mapParsed(parseStep(event.currentTarget.value), (step) => ({ ...current(), step })))}
              />
            </label>
            <label>From
              <select name={`animation-from-${props.index}`} value={current().from ?? 'first'} onChange={(event) => props.edit('from', { ok: true, value: { ...current(), from: event.currentTarget.value as Stagger['from'] } })}>
                <For each={STAGGER_FROM}>{(from) => <option value={from.value}>{from.label}</option>}</For>
              </select>
            </label>
          </div>
        )}
      </Show>
    </>
  );
}

/** What a scroll play follows: this element crossing the view (over which part of it) or the page, and where in it. */
function ScrollFields(props: { api: ContentEditorApi; link: ScrollLink; index: number; field(name: string): string; edit(name: string, parsed: Parsed<ScrollLink>): boolean }): JSX.Element {
  const patch = (name: string, change: Partial<ScrollLink>) => props.edit(name, patchScrollLink(props.link, change));
  const percent = (name: 'start' | 'end', text: string) => {
    const parsed = parsePercent(text);
    return parsed.ok ? patch(name, { [name]: parsed.value }) : props.edit(name, parsed);
  };
  return (
    <div class="field-grid">
      <label>Follows
        <select name={`animation-scroll-source-${props.index}`} value={props.link.source} onChange={(event) => patch('scroll-source', { source: event.currentTarget.value as ScrollLink['source'] })}>
          <For each={SCROLL_SOURCES}>{(source) => <option value={source.value}>{source.label}</option>}</For>
        </select>
      </label>
      <Show when={props.link.source === 'view'}>
        <label>Range
          <select name={`animation-scroll-range-${props.index}`} value={props.link.range ?? 'cover'} onChange={(event) => patch('scroll-range', { range: event.currentTarget.value as ScrollLink['range'] })}>
            <For each={SCROLL_RANGES}>{(range) => <option value={range.value}>{range.label}</option>}</For>
          </select>
        </label>
      </Show>
      <For each={['start', 'end'] as const}>
        {(name) => (
          <label>{name === 'start' ? 'Start %' : 'End %'}
            <input
              name={`animation-scroll-${name}-${props.index}`}
              type="number" min="0" max="100"
              placeholder={name === 'start' ? '0' : '100'}
              value={props.link[name] ?? ''}
              aria-invalid={props.api.isInvalid(props.field(name))}
              onChange={(event) => percent(name, event.currentTarget.value)}
            />
          </label>
        )}
      </For>
    </div>
  );
}

/** What a play does not do as one might expect: a missing source, a click without a button, a stagger without children, focus, scroll. */
function PlayNotes(props: { api: ContentEditorApi; node: Node; play: NodeAnimation; index: number }): JSX.Element {
  const doc = () => props.api.document();
  const issue = (suffix: string) => getAnimationReferenceIssues(doc()).find((each) => each.nodeId === props.node.id && each.path.endsWith(`/animations/${props.index}/${suffix}`));
  const missing = () => missingSource(doc(), props.play);
  const source = () => (props.play.triggerNodeId === undefined ? props.node : doc().nodes[props.play.triggerNodeId]);
  const notes = () => [
    missing() ? 'Started by an element that no longer exists.' : '',
    !missing() && (issue('trigger') ?? issue('triggerNodeId')) ? 'A click needs a button without a link.' : '',
    issue('stagger') ? 'Playing on each child needs an element with children.' : '',
    props.play.trigger === 'focus' && source() && !isFocusable(source()!) ? 'Plays only when something inside it can take focus.' : '',
    props.play.trigger === 'scroll'
      ? `In browsers without scroll-linked animation this shows still${props.play.scroll?.source === 'view' && props.play.scroll.range === 'entry' ? ', or plays once when scrolled into view' : ''}.`
      : '',
  ].filter(Boolean);
  return <div aria-live="polite"><For each={notes()}>{(note) => <p class="layout-note">{note}</p>}</For></div>;
}

/** Renderer warnings a play row already gives in its own words: a missing timeline or source, a click without a button, a stagger without children. */
const EXPLAINED = /^(A click animation must be started|A stagger plays over|An animation is started by node .*, which does not exist)/;
function explainedInRow(warning: RenderWarning): boolean {
  return warning.code === 'missing-timeline' || EXPLAINED.test(warning.message);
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
