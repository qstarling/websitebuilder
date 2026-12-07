/**
 * The Timeline dock's model, as pure functions: the cues of a page (the plays that start together), each cue's
 * tracks, the geometry of its time axis, snapping and keyboard steps, the words its sliders say, and the edits its
 * drags and nudges make. `TimelineDock.tsx` draws it.
 */

import {
  DEFAULT_TIMELINE_DURATION,
  getTimeline,
  nodesUsingTimeline,
  setPlayDelay,
  setStagger,
  updateTimeline,
  type AnimationTrigger,
  type Keyframe,
  type Node,
  type NodeAnimation,
  type SiteDocument,
  type Timeline,
} from '@portfolio-blog/document';
import { MAX_ANIMATION_TIME, playTargets, type PlayRef } from '@portfolio-blog/renderer';
import { MAX_STAGGER_STEP, startingValue } from './animation-editing';
import { layerOrder } from './editor-state';
import { layerName } from './inspector-state';

// =============================================================================
// Cues and tracks
// =============================================================================

/** Plays that start together: the same trigger on the same source. */
export interface Cue {
  key: string;
  trigger: AnimationTrigger;
  /** The node whose state starts the cue; null for page load and page scrolling. */
  sourceId: string | null;
  label: string;
  plays: PlayRef[];
}

/** The nodes of the tree under `rootId`, the root first when it is a node (a component being edited). */
function treeNodes(doc: SiteDocument, rootId: string): Node[] {
  const root = Object.hasOwn(doc.nodes, rootId) ? doc.nodes[rootId] : undefined;
  return [...(root ? [root] : []), ...layerOrder(doc, rootId)];
}

/** Which cue a play belongs to, and the node that starts it. */
function cueOf(node: Node, play: NodeAnimation): { key: string; sourceId: string | null } {
  if (play.trigger === 'load') return { key: 'load', sourceId: null };
  if (play.trigger === 'scroll') return play.scroll?.source === 'page' ? { key: 'scroll:page', sourceId: null } : { key: `scroll:${node.id}`, sourceId: node.id };
  const sourceId = play.triggerNodeId ?? node.id;
  return { key: `${play.trigger}:${sourceId}`, sourceId };
}

const quoted = (doc: SiteDocument, id: string) => `“${Object.hasOwn(doc.nodes, id) ? layerName(doc, doc.nodes[id]!) : id}”`;

/** How a cue is named: "On load", "When “Hero” scrolls into view", "While “Menu” is pressed", "Scrolling: page". */
export function cueLabel(doc: SiteDocument, trigger: AnimationTrigger, sourceId: string | null): string {
  if (sourceId === null) return trigger === 'scroll' ? 'Scrolling: page' : 'On load';
  const source = quoted(doc, sourceId);
  const labels: Record<Exclude<AnimationTrigger, 'load'>, string> = {
    'in-view': `When ${source} scrolls into view`,
    hover: `While ${source} is hovered`,
    focus: `While ${source} has focus`,
    click: `While ${source} is pressed`,
    scroll: `Scrolling: ${source}`,
  };
  return labels[trigger as Exclude<AnimationTrigger, 'load'>];
}

/** The cues of the page or component `rootId`, in the order their first play appears in the layers. */
export function cuesOf(doc: SiteDocument, rootId: string): Cue[] {
  const cues = new Map<string, Cue>();
  for (const node of treeNodes(doc, rootId)) {
    (node.animations ?? []).forEach((play, index) => {
      const { key, sourceId } = cueOf(node, play);
      const cue = cues.get(key) ?? { key, trigger: play.trigger, sourceId, label: cueLabel(doc, play.trigger, sourceId), plays: [] };
      cue.plays.push({ nodeId: node.id, index });
      cues.set(key, cue);
    });
  }
  return [...cues.values()];
}

/** The child of a stagger whose sub-bar sets the step: the one nearest the first, `factor` steps after it. */
export interface StepHandle {
  nodeId: string;
  factor: number;
}

/** One row: a play, where it starts and how long it lasts on the cue's axis (ms, or % for a scroll cue). */
export interface Track {
  nodeId: string;
  index: number;
  timeline: Timeline;
  name: string;
  start: number;
  duration: number;
  /** How many times it plays on the axis: an infinite play counts once. */
  repeats: number;
  /** Where the last of it ends. */
  end: number;
  /** For a stagger, each child and when it starts after the first. */
  children: { nodeId: string; offset: number }[];
  step?: StepHandle;
  /** How many elements play the timeline, so share its duration. */
  sharedBy: number;
}

/** The step handle of a stagger over the play's children: offsets for a step of 1000 ms give each child's factor. */
function stepHandle(doc: SiteDocument, nodeId: string, play: NodeAnimation): StepHandle | undefined {
  if (!play.stagger) return undefined;
  const factors = playTargets(doc, nodeId, { ...play.stagger, step: 1000 }).map(([id, offset]) => ({ nodeId: id, factor: offset / 1000 }));
  const positive = factors.filter((each) => each.factor > 0);
  return positive.length === 0 ? undefined : positive.reduce((best, each) => (each.factor < best.factor ? each : best));
}

function trackOf(doc: SiteDocument, ref: PlayRef, scroll: boolean): Track | null {
  const node = doc.nodes[ref.nodeId];
  const play = node?.animations?.[ref.index];
  const timeline = play ? getTimeline(doc, play.timelineId) : undefined;
  if (!node || !play || !timeline) return null;
  const link = play.scroll;
  const start = scroll ? link?.start ?? 0 : (timeline.delay ?? 0) + (play.delay ?? 0);
  const duration = scroll ? (link?.end ?? 100) - start : timeline.duration ?? DEFAULT_TIMELINE_DURATION;
  const repeats = scroll || play.iterations === 'infinite' ? 1 : play.iterations ?? 1;
  const children = play.stagger ? playTargets(doc, node.id, play.stagger).map(([nodeId, offset]) => ({ nodeId, offset })) : [];
  const step = stepHandle(doc, node.id, play);
  const end = start + duration * repeats + Math.max(0, ...children.map((child) => child.offset));
  return { ...ref, timeline, name: layerName(doc, node), start, duration, repeats, end, children, ...(step ? { step } : {}), sharedBy: nodesUsingTimeline(doc, timeline.id).length };
}

/** The rows of `cue`, one per play whose timeline exists. */
export function tracksOf(doc: SiteDocument, cue: Cue): Track[] {
  return cue.plays.map((ref) => trackOf(doc, ref, cue.trigger === 'scroll')).filter((track): track is Track => track !== null);
}

// =============================================================================
// Geometry
// =============================================================================

export interface Axis {
  min: number;
  max: number;
  unit: 'ms' | '%';
}

/** How long a cue runs: until its last row ends. */
export function cueLength(tracks: readonly Track[]): number {
  return Math.max(0, ...tracks.map((track) => track.end));
}

/** A cue's axis: from its earliest start (or 0) to its end, in ms; a scroll cue's is 0–100 %. */
export function axisOf(cue: Cue, tracks: readonly Track[]): Axis {
  if (cue.trigger === 'scroll') return { min: 0, max: 100, unit: '%' };
  return { min: Math.min(0, ...tracks.map((track) => track.start)), max: Math.max(100, cueLength(tracks)), unit: 'ms' };
}

/** Pixels per unit at zoom 1: a second is 240 px, a whole scroll 600 px. */
const SCALE = { ms: 0.24, '%': 6 } as const;
export const ZOOMS: readonly number[] = [0.5, 1, 2, 4];

/** Pixels per unit of `axis` at `zoom`. */
export const pxPerUnit = (axis: Axis, zoom: number): number => SCALE[axis.unit] * zoom;
/** Where `value` is drawn, from the axis' start. */
export const toPx = (value: number, axis: Axis, zoom: number): number => (value - axis.min) * pxPerUnit(axis, zoom);
/** The value drawn at `px` from the axis' start. */
export const toValue = (px: number, axis: Axis, zoom: number): number => px / pxPerUnit(axis, zoom) + axis.min;

/** `value` moved to the nearest of `targets` within `within`, else to the nearest multiple of `grid`. */
export function snap(value: number, targets: readonly number[], grid = 10, within = 0): number {
  let best: number | undefined;
  for (const target of targets) {
    if (Math.abs(target - value) <= within && (best === undefined || Math.abs(target - value) < Math.abs(best - value))) best = target;
  }
  return best ?? Math.round(value / grid) * grid;
}

/** Where a slider's value can go, and how far its keys move it. */
export interface SliderRange {
  min: number;
  max: number;
  /** An arrow key's step, and with Shift. */
  small: number;
  big: number;
  /** Page Up and Page Down's step: a tenth of the range when left out. */
  page?: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const ARROWS: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 };

/**
 * The value a slider key moves `value` to, or null for a key that is not a slider key: arrows by `small` (`big`
 * with Shift), PageUp and PageDown by `page` (or a tenth of the range, in whole `small` steps), Home and End to the
 * ends.
 */
export function stepValue(key: string, shift: boolean, value: number, range: SliderRange): number | null {
  const page = range.page ?? Math.max(range.small, Math.round((range.max - range.min) / 10 / range.small) * range.small);
  const moves: Readonly<Record<string, number>> = { PageUp: value + page, PageDown: value - page, Home: range.min, End: range.max };
  const next = Object.hasOwn(ARROWS, key) ? value + ARROWS[key]! * (shift ? range.big : range.small) : moves[key];
  return next === undefined ? null : clamp(next, range.min, range.max);
}

// =============================================================================
// Words
// =============================================================================

/** "240 ms", "1.2 s", or "40 %" on a scroll axis. */
export function formatValue(value: number, unit: Axis['unit'] = 'ms'): string {
  if (unit === '%') return `${Math.round(value)} %`;
  return Math.abs(value) < 1000 ? `${Math.round(value)} ms` : `${Number((value / 1000).toFixed(2))} s`;
}

/** The playhead: "320 ms of 1.2 s", or "40 %". */
export const playheadText = (value: number, length: number, unit: Axis['unit']): string =>
  unit === '%' ? formatValue(value, unit) : `${formatValue(value)} of ${formatValue(length)}`;

/** A bar: "Hero heading, fade, starts at 240 ms". */
export const barText = (track: Track, unit: Axis['unit']): string => `${track.name}, ${track.timeline.id}, starts at ${formatValue(track.start, unit)}`;

/** A duration handle: "600 ms, shared by 3 elements". */
export const durationText = (track: Track): string => `${formatValue(track.duration)}${track.sharedBy > 1 ? `, shared by ${track.sharedBy} elements` : ''}`;

/** A keyframe diamond: "opacity keyframe at 40 %, 240 ms", without the ms on a scroll axis; `property` null for a whole frame. */
export const diamondText = (property: string | null, time: number, duration: number, unit: Axis['unit']): string =>
  `${property === null ? 'Keyframe' : `${property} keyframe`} at ${Math.round(time * 100)} %${unit === '%' ? '' : `, ${formatValue(time * duration)}`}`;

// =============================================================================
// Lanes and keyframes
// =============================================================================

/** A keyframe on a lane: its index in the timeline and its time (0–1). */
export interface Diamond {
  index: number;
  time: number;
}

/** A lane: every frame (`property` null), or the frames that set one property; diamonds in time order. */
export interface Lane {
  property: string | null;
  diamonds: Diamond[];
}

const byTime = (a: Diamond, b: Diamond) => a.time - b.time || a.index - b.index;

/** The "All properties" lane, then one lane per property the timeline animates, in the order they first appear. */
export function lanesOf(timeline: Timeline): Lane[] {
  const frames = timeline.keyframes.map((frame, index) => ({ index, time: frame.time, frame }));
  const properties = [...new Set(timeline.keyframes.flatMap((frame) => Object.keys(frame.properties)))];
  return [
    { property: null, diamonds: frames.map(({ index, time }) => ({ index, time })).sort(byTime) },
    ...properties.map((property) => ({
      property,
      diamonds: frames.filter(({ frame }) => Object.hasOwn(frame.properties, property)).map(({ index, time }) => ({ index, time })).sort(byTime),
    })),
  ];
}

/** A keyframe time, kept from 0 to 1 and to a thousandth. */
const frameTime = (time: number) => Math.round(clamp(time, 0, 1) * 1000) / 1000;

function editFrames(doc: SiteDocument, id: string, edit: (frames: Keyframe[]) => Keyframe[]): SiteDocument {
  const timeline = getTimeline(doc, id);
  if (!timeline) return doc;
  const keyframes = edit(timeline.keyframes);
  return keyframes === timeline.keyframes ? doc : updateTimeline(doc, id, { keyframes: keyframes as Timeline['keyframes'] });
}

/**
 * Moves keyframe `index` to `time`. Onto another frame's time, it merges into that frame, its own properties winning
 * (it is the one being placed).
 */
export function moveKeyframe(doc: SiteDocument, id: string, index: number, time: number): SiteDocument {
  const at = frameTime(time);
  return editFrames(doc, id, (frames) => {
    const moved = frames[index];
    if (!moved || moved.time === at) return frames;
    const onto = frames.findIndex((frame, i) => i !== index && frame.time === at);
    if (onto < 0) return frames.map((frame, i) => (i === index ? { ...frame, time: at } : frame));
    return frames.flatMap((frame, i) => (i === index ? [] : i === onto ? [{ ...frame, properties: { ...frame.properties, ...moved.properties } }] : [frame]));
  });
}

/**
 * Moves one property of keyframe `from` to `time`: out of a frame that sets others too (splitting it), into the frame
 * at `time` (merging, the moved value winning) or a new one there.
 */
export function moveKeyframeProperty(doc: SiteDocument, id: string, from: number, property: string, time: number): SiteDocument {
  const frame = getTimeline(doc, id)?.keyframes[from];
  if (!frame || !Object.hasOwn(frame.properties, property)) return doc;
  if (Object.keys(frame.properties).length === 1) return moveKeyframe(doc, id, from, time);
  const at = frameTime(time);
  if (frame.time === at) return doc;
  const { [property]: value, ...rest } = frame.properties;
  return editFrames(doc, id, (frames) => {
    const split = frames.map((each, i) => (i === from ? { ...each, properties: rest } : each));
    const onto = split.findIndex((each) => each.time === at);
    if (onto < 0) return [...split, { time: at, properties: { [property]: value! } }];
    return split.map((each, i) => (i === onto ? { ...each, properties: { ...each.properties, [property]: value! } } : each));
  });
}

/**
 * Adds a keyframe at `time` on a lane: for a property lane, the property at its starting value (on the frame already
 * there, if any, unless it sets the property); for the whole-frame lane, an empty frame unless one is there.
 */
export function addKeyframeAt(doc: SiteDocument, id: string, time: number, property: string | null): SiteDocument {
  const at = frameTime(time);
  return editFrames(doc, id, (frames) => {
    const onto = frames.findIndex((frame) => frame.time === at);
    if (property === null) return onto < 0 ? [...frames, { time: at, properties: {} }] : frames;
    const added = { [property]: startingValue(property) };
    if (onto < 0) return [...frames, { time: at, properties: added }];
    if (Object.hasOwn(frames[onto]!.properties, property)) return frames;
    return frames.map((frame, i) => (i === onto ? { ...frame, properties: { ...frame.properties, ...added } } : frame));
  });
}

/** Removes a whole keyframe (not the last one) or, on a property lane, the property from it. */
export function removeFromLane(doc: SiteDocument, id: string, index: number, property: string | null): SiteDocument {
  return editFrames(doc, id, (frames) => {
    if (property !== null) {
      return frames.map((frame, i) => {
        if (i !== index) return frame;
        const { [property]: _removed, ...rest } = frame.properties;
        return { ...frame, properties: rest };
      });
    }
    return frames.length > 1 ? frames.filter((_, i) => i !== index) : frames;
  });
}

/** The frame at `time` (rounded as a move rounds it) that sets `property`, any frame there for null; -1 when none. */
export function frameAt(timeline: Timeline, time: number, property: string | null): number {
  const at = frameTime(time);
  return timeline.keyframes.findIndex((frame) => frame.time === at && (property === null || Object.hasOwn(frame.properties, property)));
}

/** Where the playhead is on a track's first play, as a keyframe time (0–1). */
export const timeOnTrack = (track: Track, value: number): number => frameTime(track.duration === 0 ? 0 : (value - track.start) / track.duration);

// =============================================================================
// Edits from bars
// =============================================================================

/** Starts the play at `start` by changing its own delay, never the timeline's, which other plays share. */
export function setPlayStart(doc: SiteDocument, track: Track, start: number): SiteDocument {
  const delay = clamp(Math.round(start - (track.timeline.delay ?? 0)), -MAX_ANIMATION_TIME, MAX_ANIMATION_TIME);
  return setPlayDelay(doc, track.nodeId, track.index, delay === 0 ? undefined : delay);
}

/** Sets the timeline's duration, for every play of it. */
export const setDuration = (doc: SiteDocument, track: Track, ms: number): SiteDocument =>
  updateTimeline(doc, track.timeline.id, { duration: clamp(Math.round(ms), 0, MAX_ANIMATION_TIME) });

/** Sets a stagger's step from where its step handle's child starts. */
export function setStepFrom(doc: SiteDocument, track: Track, step: number): SiteDocument {
  const stagger = doc.nodes[track.nodeId]?.animations?.[track.index]?.stagger;
  return stagger ? setStagger(doc, track.nodeId, track.index, { ...stagger, step: clamp(Math.round(step), 0, MAX_STAGGER_STEP) }) : doc;
}

/** The current step of a track's stagger, in ms. */
export const stepOf = (doc: SiteDocument, track: Track): number => doc.nodes[track.nodeId]?.animations?.[track.index]?.stagger?.step ?? 0;

/**
 * The undo groups of keyboard nudges: repeated presses on one slider within the history's group window are one
 * step. The keys are the Animation panel's own field names, so its error shows beside the same field.
 */
export const nudgeKey = {
  delay: (track: Track) => `animation:${track.nodeId}:delay-${track.index}`,
  step: (track: Track) => `animation:${track.nodeId}:step-${track.index}`,
  duration: (track: Track) => `timeline:${track.timeline.id}:duration`,
  frame: (timelineId: string, index: number) => `timeline:${timelineId}:keyframe-${index}-time`,
  property: (timelineId: string, property: string) => `timeline:${timelineId}:${property}-time`,
};
