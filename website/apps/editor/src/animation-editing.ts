/**
 * Edits to timelines and to the animations a node plays, as pure document transforms, plus the parsing the
 * Animation panel's fields need. The document package owns the model (adding and removing timelines, keeping
 * references in step); these are the panel's steps on top of it. Keyframe values are checked by the panel with
 * the renderer's own `keyframeValueProblem` before they are saved.
 */

import {
  addTimeline,
  clickSources,
  defaultKeyframes,
  getTimeline,
  setNodeAnimations,
  updateTimeline,
  type AnimationTrigger,
  type AnimationType,
  type Keyframe,
  type Node,
  type NodeAnimation,
  type ScrollLink,
  type SiteDocument,
  type Stagger,
  type Timeline,
} from '@portfolio-blog/document';
import { ANIMATABLE_PROPERTIES, DEFAULT_ANIMATION_DURATION, LEAF_TYPES, MAX_ANIMATION_ITERATIONS, MAX_ANIMATION_TIME } from '@portfolio-blog/renderer';
import { layerOrder } from './editor-state';
import { cssName } from './style-editing';

export const ANIMATION_TYPES: readonly { value: AnimationType; label: string }[] = [
  { value: 'fade', label: 'Fade' },
  { value: 'slide', label: 'Slide up' },
  { value: 'scale', label: 'Scale' },
  { value: 'rotate', label: 'Rotate' },
  { value: 'custom', label: 'Custom' },
];

export const TRIGGERS: readonly { value: AnimationTrigger; label: string }[] = [
  { value: 'in-view', label: 'When scrolled into view' },
  { value: 'load', label: 'When the page loads' },
  { value: 'hover', label: 'While hovered' },
  { value: 'focus', label: 'While focused' },
  { value: 'click', label: 'While a button is pressed' },
  { value: 'scroll', label: 'Linked to scrolling' },
];

/** Which child a stagger starts from. */
export const STAGGER_FROM: readonly { value: NonNullable<Stagger['from']>; label: string }[] = [
  { value: 'first', label: 'First child' },
  { value: 'last', label: 'Last child' },
  { value: 'center', label: 'Center out' },
];

/** The step a new stagger starts with, in ms. */
export const DEFAULT_STAGGER_STEP = 80;
/** The longest step between two children of a stagger, in ms, as the schema allows. */
export const MAX_STAGGER_STEP = 10_000;

/** What a scroll play follows. */
export const SCROLL_SOURCES: readonly { value: ScrollLink['source']; label: string }[] = [
  { value: 'view', label: 'This element crossing the view' },
  { value: 'page', label: 'The page scrolling' },
];

/** The part of an element's way across the view a scroll play spans. */
export const SCROLL_RANGES: readonly { value: NonNullable<ScrollLink['range']>; label: string }[] = [
  { value: 'cover', label: 'From entering to leaving the view' },
  { value: 'contain', label: 'While wholly in view' },
  { value: 'entry', label: 'While scrolling into view' },
  { value: 'exit', label: 'While scrolling out of view' },
];

/** The easings offered as suggestions; any `cubic-bezier()` or `steps()` the renderer accepts can be typed too. */
export const EASING_SUGGESTIONS: readonly string[] = ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear'];

const typeLabel = (type: AnimationType): string => ANIMATION_TYPES.find((entry) => entry.value === type)?.label ?? type;

/** How a timeline is named in lists: its id, kind and length, e.g. `fade-x1y2z3 · Fade · 600 ms`. */
export function timelineLabel(timeline: Timeline): string {
  return `${timeline.id} · ${typeLabel(timeline.type)} · ${timeline.duration ?? DEFAULT_ANIMATION_DURATION} ms`;
}

/** The document's timelines, sorted by id, so lists keep their order as timelines are edited. */
export function listTimelines(doc: SiteDocument): Timeline[] {
  return Object.values(doc.animations).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** How long one play of a timeline lasts on the canvas, delay included, in ms. */
export function playLength(timeline: Timeline): number {
  return Math.max(0, timeline.delay ?? 0) + (timeline.duration ?? DEFAULT_ANIMATION_DURATION);
}

/** Whether every keyframe is empty, so a preset plays its built-in motion. */
export function usesPresetMotion(timeline: Timeline): boolean {
  return timeline.type !== 'custom' && timeline.keyframes.every((frame) => Object.keys(frame.properties).length === 0);
}

/** Whether a timeline's first frame hides the element: a preset's does, as does a custom frame at 0 with opacity 0. */
export function startsHidden(timeline: Timeline): boolean {
  if (usesPresetMotion(timeline)) return true;
  return timeline.keyframes.some((frame) => frame.time === 0 && Object.hasOwn(frame.properties, 'opacity') && Number(frame.properties.opacity) === 0);
}

/**
 * What a click play does once its button is released: an infinite one stops; any other plays backwards and stays at
 * its first frame, which may hide the element.
 */
export function releaseNote(doc: SiteDocument, play: NodeAnimation): string {
  if (play.iterations === 'infinite') return 'Released, it stops, and the element looks as it does without the animation.';
  const timeline = getTimeline(doc, play.timelineId);
  if (timeline && startsHidden(timeline)) return 'Released, it plays backwards and stays at its first keyframe, so the element ends hidden. Start the timeline visible to keep it shown.';
  return 'Released, it plays backwards and stays at its first keyframe.';
}

// =============================================================================
// What a node plays
// =============================================================================

const animationsOf = (doc: SiteDocument, nodeId: string): NodeAnimation[] =>
  (Object.hasOwn(doc.nodes, nodeId) ? doc.nodes[nodeId]!.animations : undefined) ?? [];

/** Makes the node play `timelineId` too, started by `trigger`. */
export function attachTimeline(doc: SiteDocument, nodeId: string, timelineId: string, trigger: AnimationTrigger): SiteDocument {
  return setNodeAnimations(doc, nodeId, [...animationsOf(doc, nodeId), { timelineId, trigger }]);
}

/** Adds a new timeline of `type` and makes the node play it. */
export function attachNewTimeline(
  doc: SiteDocument,
  nodeId: string,
  type: AnimationType,
  trigger: AnimationTrigger,
): { document: SiteDocument; timelineId: string } {
  const added = addTimeline(doc, type);
  return { document: attachTimeline(added.document, nodeId, added.timeline.id, trigger), timelineId: added.timeline.id };
}

/** Changes the node's `index`th animation. `iterations: undefined` goes back to playing once. */
export function updateNodeAnimation(doc: SiteDocument, nodeId: string, index: number, patch: Partial<NodeAnimation>): SiteDocument {
  const animations = animationsOf(doc, nodeId);
  if (!animations[index]) return doc;
  const next = animations.map((animation, i) => {
    if (i !== index) return animation;
    const merged: NodeAnimation = { ...animation, ...patch };
    if (merged.iterations === undefined) delete merged.iterations;
    return merged;
  });
  return setNodeAnimations(doc, nodeId, next);
}

/** Stops the node playing its `index`th animation. The timeline stays, for other nodes or later. */
export function detachAnimation(doc: SiteDocument, nodeId: string, index: number): SiteDocument {
  return setNodeAnimations(doc, nodeId, animationsOf(doc, nodeId).filter((_, i) => i !== index));
}

/** The page a node is on, or the component it belongs to: where the nodes that can start its plays are. */
export function treeRoot(doc: SiteDocument, nodeId: string): string {
  let id = nodeId;
  for (const seen = new Set<string>(); Object.hasOwn(doc.nodes, id) && !seen.has(id); ) {
    seen.add(id);
    const parentId = doc.nodes[id]!.parentId;
    if (typeof parentId !== 'string') return id;
    id = parentId;
  }
  return id;
}

/**
 * The other elements that can start the node's `trigger` plays, in tree order: the buttons that render as
 * `<button>` for a click, and any other element on its page (or in its component) otherwise.
 */
export function triggerSources(doc: SiteDocument, nodeId: string, trigger: AnimationTrigger): Node[] {
  const root = treeRoot(doc, nodeId);
  const nodes = trigger === 'click' ? clickSources(doc, root) : layerOrder(doc, root);
  return nodes.filter((node) => node.id !== nodeId);
}

/** Whether a node has children a stagger can play over: it is not a leaf or a component instance. */
export function canStagger(node: Node): boolean {
  return !LEAF_TYPES.has(node.type);
}

/** Whether a node can take focus itself (a button or a link block), so a focus play does not need something inside it. */
export function isFocusable(node: Node): boolean {
  return node.type === 'button' || (node.type === 'interactive' && node.properties?.kind === 'link');
}

/** `link` with `patch` applied (`undefined` removes a field), or why not: the start must come before the end. */
export function patchScrollLink(link: ScrollLink, patch: Partial<ScrollLink>): Parsed<ScrollLink> {
  const next: ScrollLink = { ...link, ...patch };
  for (const key of Object.keys(next) as (keyof ScrollLink)[]) if (next[key] === undefined) delete next[key];
  if (next.source === 'page') delete next.range;
  return (next.start ?? 0) < (next.end ?? 100) ? { ok: true, value: next } : { ok: false, reason: 'the start must come before the end' };
}

// =============================================================================
// Timelines and keyframes
// =============================================================================

/**
 * Changes a timeline's type. A timeline switched to custom while its keyframes are still empty gets the custom
 * starting keyframes, so it keeps animating instead of doing nothing.
 */
export function setTimelineType(doc: SiteDocument, id: string, type: AnimationType): SiteDocument {
  const timeline = getTimeline(doc, id);
  if (!timeline) return doc;
  const keyframes = type === 'custom' && usesPresetMotion(timeline) ? defaultKeyframes('custom') : timeline.keyframes;
  return updateTimeline(doc, id, { type, keyframes });
}

function withKeyframes(doc: SiteDocument, id: string, edit: (keyframes: Keyframe[]) => Keyframe[]): SiteDocument {
  const timeline = getTimeline(doc, id);
  return timeline ? updateTimeline(doc, id, { keyframes: edit(timeline.keyframes) }) : doc;
}

/** Times tried, in order, for a new keyframe: the ends first, then ever finer steps between. */
const NEW_KEYFRAME_TIMES = [1, 0, 0.5, 0.25, 0.75];

/** Adds an empty keyframe at the first of 1, 0, 0.5, 0.25 and 0.75 that has none yet (or at 1). */
export function addKeyframe(doc: SiteDocument, id: string): SiteDocument {
  return withKeyframes(doc, id, (keyframes) => {
    const time = NEW_KEYFRAME_TIMES.find((candidate) => !keyframes.some((frame) => frame.time === candidate)) ?? 1;
    return [...keyframes, { time, properties: {} }];
  });
}

/** Removes a keyframe, except the last one: a timeline always has at least one. */
export function removeKeyframe(doc: SiteDocument, id: string, index: number): SiteDocument {
  return withKeyframes(doc, id, (keyframes) => (keyframes.length > 1 ? keyframes.filter((_, i) => i !== index) : keyframes));
}

export function setKeyframeTime(doc: SiteDocument, id: string, index: number, time: number): SiteDocument {
  return withKeyframes(doc, id, (keyframes) => keyframes.map((frame, i) => (i === index ? { ...frame, time } : frame)));
}

/** Sets, or with `undefined` removes, one property of a keyframe. */
export function setKeyframeValue(doc: SiteDocument, id: string, index: number, property: string, value: string | number | undefined): SiteDocument {
  return withKeyframes(doc, id, (keyframes) =>
    keyframes.map((frame, i) => {
      if (i !== index) return frame;
      const properties = { ...frame.properties };
      if (value === undefined) delete properties[property];
      else properties[property] = value;
      return { ...frame, properties };
    }),
  );
}

/**
 * What a property starts at when it is added to a keyframe: its resting value, so adding it changes nothing until
 * it is edited, and it is always one the renderer writes.
 */
const STARTING_VALUES: Readonly<Record<string, string | number>> = {
  opacity: 1,
  translate: '0 0',
  scale: 1,
  rotate: 0,
  transform: 'none',
  filter: 'none',
  color: 'currentColor',
  'background-color': 'transparent',
  'border-color': 'currentColor',
  'box-shadow': 'none',
};

export function startingValue(property: string): string | number {
  return Object.hasOwn(STARTING_VALUES, property) ? STARTING_VALUES[property]! : 0;
}

/** The properties a keyframe could still animate, in the renderer's order. */
export function unusedProperties(frame: Keyframe): string[] {
  const used = new Set(Object.keys(frame.properties).map(cssName));
  return ANIMATABLE_PROPERTIES.filter((property) => !used.has(property));
}

// =============================================================================
// Fields
// =============================================================================

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/** A duration in ms: a number from 0 to the renderer's limit. */
export function parseDuration(text: string): Parsed<number> {
  return parseNumber(text, 0, MAX_ANIMATION_TIME, `enter a number of milliseconds from 0 to ${MAX_ANIMATION_TIME}`);
}

/** A delay in ms. A negative delay starts the animation part way through, as in CSS. */
export function parseDelay(text: string): Parsed<number> {
  return parseNumber(text, -MAX_ANIMATION_TIME, MAX_ANIMATION_TIME, `enter a number of milliseconds up to ${MAX_ANIMATION_TIME}`);
}

/** A keyframe's time, as a fraction of the duration from 0 to 1. */
export function parseKeyframeTime(text: string): Parsed<number> {
  return parseNumber(text, 0, 1, 'enter a time from 0 (the start) to 1 (the end)');
}

function parseNumber(text: string, min: number, max: number, reason: string): Parsed<number> {
  const trimmed = text.trim();
  const value = Number(trimmed);
  return trimmed !== '' && Number.isFinite(value) && value >= min && value <= max ? { ok: true, value } : { ok: false, reason };
}

/** The ms between one child of a stagger starting and the next. */
export function parseStep(text: string): Parsed<number> {
  return parseNumber(text, 0, MAX_STAGGER_STEP, `enter a number of milliseconds from 0 to ${MAX_STAGGER_STEP}`);
}

/** A play's extra delay in ms: empty for none, or a number that may be negative. */
export function parsePlayDelay(text: string): Parsed<number | undefined> {
  return text.trim() === '' ? { ok: true, value: undefined } : parseDelay(text);
}

/** A percentage from 0 to 100, or empty for the default. */
export function parsePercent(text: string): Parsed<number | undefined> {
  return text.trim() === '' ? { ok: true, value: undefined } : parseNumber(text, 0, 100, 'enter a percentage from 0 to 100');
}

/** How many times an animation plays: empty for once (the default), a whole number, or `infinite`. */
export function parseIterations(text: string): Parsed<number | 'infinite' | undefined> {
  const trimmed = text.trim().toLowerCase();
  if (trimmed === '') return { ok: true, value: undefined };
  if (trimmed === 'infinite') return { ok: true, value: 'infinite' };
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 1 && value <= MAX_ANIMATION_ITERATIONS
    ? { ok: true, value }
    : { ok: false, reason: `enter a whole number from 1 to ${MAX_ANIMATION_ITERATIONS}, or infinite` };
}
