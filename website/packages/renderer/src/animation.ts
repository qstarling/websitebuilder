/**
 * Timelines -> CSS `@keyframes`, the `animation` shorthand for one play of a timeline, and the editor's preview of
 * one. Which element plays what, and when, is `motion.ts`.
 *
 * Keyframe properties are allow-listed and their values go through the same checks as node styles
 * (`resolveDeclaration`), so a keyframe cannot inject CSS any more than a style can.
 */

import type { SiteDocument, ThemeTokens, Timeline } from '@portfolio-blog/schema-ts';
import { isRecord } from '@portfolio-blog/document/helpers';
import { buildTokenIndex, formatNumber, resolveDeclaration, toKebab, type DeclarationResult, type TokenIndex } from './css.js';
import { nodeSelector } from './escape.js';
import type { RenderWarning } from './types.js';

/** Used when a timeline has no (valid) duration, in ms. */
export const DEFAULT_ANIMATION_DURATION = 600;
/** Longest duration or delay written, in ms: ten minutes is already far past any page animation. */
export const MAX_ANIMATION_TIME = 600_000;
/** Most times an animation repeats, short of `infinite`; the schema allows no more. */
export const MAX_ANIMATION_ITERATIONS = 1000;

/** Properties a keyframe may animate: what moves, fades or recolours an element without changing its layout. */
export const ANIMATABLE_PROPERTIES: readonly string[] = [
  'opacity',
  'translate',
  'scale',
  'rotate',
  'transform',
  'filter',
  'color',
  'background-color',
  'border-color',
  'box-shadow',
];
const ANIMATABLE = new Set(ANIMATABLE_PROPERTIES);

/**
 * What a preset timeline does when its keyframes say nothing. They use the individual `translate`, `scale` and
 * `rotate` properties rather than `transform`, so a node style's own transform is left alone.
 */
const PRESET_KEYFRAMES: Readonly<Record<Exclude<Timeline['type'], 'custom'>, readonly (readonly [number, string[]])[]>> = {
  fade: [[0, ['opacity: 0']], [100, ['opacity: 1']]],
  slide: [[0, ['opacity: 0', 'translate: 0 24px']], [100, ['opacity: 1', 'translate: 0 0']]],
  scale: [[0, ['opacity: 0', 'scale: 0.9']], [100, ['opacity: 1', 'scale: 1']]],
  rotate: [[0, ['opacity: 0', 'rotate: -12deg']], [100, ['opacity: 1', 'rotate: 0deg']]],
};

const EASING_KEYWORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
const STEP_POSITIONS = new Set(['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end']);
const NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * `easing` as the renderer writes it, or why it cannot: a keyword, `cubic-bezier()` with x values from 0 to 1, or
 * `steps()`. The result is rebuilt from the parsed numbers, never copied from the input.
 */
export function parseEasing(easing: unknown): DeclarationResult {
  const invalid = { ok: false, reason: 'use linear, ease, ease-in, ease-out, ease-in-out, cubic-bezier(x1, y1, x2, y2) or steps(n)' } as const;
  if (typeof easing !== 'string') return invalid;
  const text = easing.trim().toLowerCase();
  if (EASING_KEYWORDS.has(text)) return { ok: true, css: text };
  const call = /^(cubic-bezier|steps)\(([^()]*)\)$/.exec(text);
  if (!call) return invalid;
  const args = call[2]!.split(',').map((arg) => arg.trim());
  if (call[1] === 'cubic-bezier') {
    if (args.length !== 4 || !args.every((arg) => NUMBER.test(arg))) return invalid;
    const [x1, y1, x2, y2] = args.map(Number) as [number, number, number, number];
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return { ok: false, reason: 'cubic-bezier x values must be from 0 to 1' };
    return { ok: true, css: `cubic-bezier(${[x1, y1, x2, y2].map(formatNumber).join(', ')})` };
  }
  const [count, position, ...rest] = args;
  if (rest.length > 0 || !/^\d+$/.test(count ?? '') || (position !== undefined && !STEP_POSITIONS.has(position))) return invalid;
  const steps = Number(count);
  if (steps < 1 || steps > MAX_ANIMATION_ITERATIONS || (position === 'jump-none' && steps < 2)) return { ok: false, reason: 'steps() needs a sensible number of steps' };
  return { ok: true, css: position === undefined ? `steps(${steps})` : `steps(${steps}, ${position})` };
}

/**
 * Why a keyframe cannot set `property` to `value`, or null when the renderer would write it. For editors, like
 * `styleValueProblem`, so a value can be refused before it is saved rather than silently dropped later.
 */
export function keyframeValueProblem(property: string, value: unknown, tokens: ThemeTokens | undefined): string | null {
  const result = keyframeDeclaration(property, value, buildTokenIndex(tokens, () => {}));
  return result.ok ? null : result.reason;
}

function keyframeDeclaration(rawProperty: string, value: unknown, tokens: TokenIndex): DeclarationResult {
  const property = toKebab(rawProperty.trim());
  if (!ANIMATABLE.has(property)) return { ok: false, reason: `"${rawProperty}" cannot be animated; use one of ${ANIMATABLE_PROPERTIES.join(', ')}` };
  // A bare number on rotate means degrees, as it does in the editor; anywhere else the usual style rules apply.
  const resolved = property === 'rotate' && typeof value === 'number' && Number.isFinite(value) ? `${formatNumber(value)}deg` : value;
  return resolveDeclaration(property, resolved, tokens);
}

/**
 * An `@keyframes` name for a timeline id. Letters, digits and `-` are kept and every other character becomes
 * `_<hex>_`, so different ids never share a name and the name is always a plain CSS identifier.
 */
export function keyframesName(timelineId: string): string {
  let name = 'pb-anim-';
  for (const char of timelineId) {
    name += /[A-Za-z0-9-]/.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`;
  }
  return name;
}

/** A timeline turned into CSS: the body of its `@keyframes`, and the timing the `animation` shorthand needs. */
export interface TimelineCss {
  /** The keyframe blocks, one per line, for `keyframesCss` to name. */
  body: string;
  /** In ms. */
  duration: number;
  easing: string;
  /** In ms. */
  delay: number;
}

/** The `@keyframes` block for a timeline under `name`. */
export function keyframesCss(name: string, css: TimelineCss): string {
  return `@keyframes ${name} {\n${css.body}\n}`;
}

export type Warn = (warning: RenderWarning) => void;
/** Warns about the timeline being written; the message follows its name. */
type WarnTimeline = (message: string) => void;

/** The keyframe blocks of a timeline (`[percent, declarations]`, by time), or null when it says nothing usable. */
function keyframeBlocks(timeline: Record<string, unknown>, tokens: TokenIndex, warn: WarnTimeline): readonly (readonly [number, readonly string[]])[] | null {
  const byPercent = new Map<number, Map<string, string>>();
  const frames = Array.isArray(timeline.keyframes) ? timeline.keyframes : [];
  let hasProperties = false;
  for (const frame of frames as unknown[]) {
    if (!isRecord(frame) || !isRecord(frame.properties)) continue;
    const time = frame.time;
    const entries = Object.entries(frame.properties);
    if (entries.length > 0) hasProperties = true;
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > 1) {
      if (entries.length > 0) warn(": a keyframe's time must be from 0 to 1; it was skipped.");
      continue;
    }
    const percent = Math.round(time * 100_000) / 1000;
    const declarations = byPercent.get(percent) ?? new Map<string, string>();
    for (const [property, value] of entries) {
      const result = keyframeDeclaration(property, value, tokens);
      // Later keyframes at the same time win, property by property, as later style entries do.
      if (result.ok) declarations.set(toKebab(property.trim()), result.css);
      else warn(`: a keyframe value was skipped: ${result.reason}.`);
    }
    if (declarations.size > 0) byPercent.set(percent, declarations);
  }
  const type = timeline.type;
  if (!hasProperties && typeof type === 'string' && Object.hasOwn(PRESET_KEYFRAMES, type)) {
    return PRESET_KEYFRAMES[type as keyof typeof PRESET_KEYFRAMES];
  }
  if (byPercent.size === 0) return null;
  return [...byPercent.entries()].sort(([a], [b]) => a - b).map(([percent, declarations]) => [percent, [...declarations.values()]]);
}

/** A time in ms within ±{@link MAX_ANIMATION_TIME}, or `fallback` with a warning. */
function timeMs(value: unknown, fallback: number, label: string, min: number, warn: WarnTimeline): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= MAX_ANIMATION_TIME) return value;
  warn(`: the ${label} must be a number of ms from ${min} to ${MAX_ANIMATION_TIME}; ${fallback}ms was used.`);
  return fallback;
}

/**
 * The CSS for one timeline, or null (with a warning) when it has no keyframes to play. A bad duration, delay or
 * easing falls back to the default with a warning instead.
 */
export function timelineCss(timeline: unknown, tokens: TokenIndex, warn: Warn, nodeId?: string): TimelineCss | null {
  if (!isRecord(timeline)) return null;
  const warnTimeline: WarnTimeline = (message) => warn({ code: 'invalid-animation', message: `Timeline "${String(timeline.id)}"${message}`, nodeId });
  const blocks = keyframeBlocks(timeline, tokens, warnTimeline);
  if (!blocks) {
    warnTimeline(' has no keyframes with properties to animate, so it does nothing.');
    return null;
  }
  const duration = timeMs(timeline.duration, DEFAULT_ANIMATION_DURATION, 'duration', 0, warnTimeline);
  const delay = timeMs(timeline.delay, 0, 'delay', -MAX_ANIMATION_TIME, warnTimeline);
  let easing = 'ease';
  if (timeline.easing !== undefined) {
    const parsed = parseEasing(timeline.easing);
    if (parsed.ok) easing = parsed.css;
    else warnTimeline(`: easing ${parsed.reason}; ease was used.`);
  }
  const body = blocks.map(([percent, declarations]) => `  ${formatNumber(percent)}% { ${declarations.join('; ')}; }`).join('\n');
  return { body, duration, easing, delay };
}

/** `iterations` as CSS, or 1 with a warning when it is not a whole number from 1 to 1000 or `infinite`. */
export function iterationCount(value: unknown, nodeId: string, warn: Warn): string {
  if (value === undefined) return '1';
  if (value === 'infinite') return 'infinite';
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ANIMATION_ITERATIONS) return String(value);
  warn({ code: 'invalid-animation', message: `Animation iterations must be a whole number from 1 to ${MAX_ANIMATION_ITERATIONS} or "infinite"; it plays once.`, nodeId });
  return '1';
}

/** `ms` brought within ±{@link MAX_ANIMATION_TIME}. */
const clampTime = (ms: number): number => Math.max(-MAX_ANIMATION_TIME, Math.min(MAX_ANIMATION_TIME, ms));

/**
 * The `animation` shorthand for one play of a timeline, `extraDelay` ms later than the timeline's own delay (the
 * total kept within the limit). `both` holds the first frame during the delay and the last after; `direction` is
 * `reverse` for a click play's way back.
 */
export function animationShorthand(name: string, css: TimelineCss, iterations: string, extraDelay = 0, direction = ''): string {
  const delay = clampTime(css.delay + extraDelay);
  return `${name} ${formatNumber(css.duration)}ms ${css.easing} ${formatNumber(delay)}ms ${iterations}${direction === '' ? '' : ` ${direction}`} both`;
}

/**
 * The preview of one timeline on one node, for an editor: the timeline's keyframes and a rule that plays them on
 * the node now, once, whatever its trigger. `!important`, so it wins over a host's own rule that holds the page's
 * animations still. Each `play` number gets keyframes of its own name, so a new play restarts the animation. Null
 * when the timeline is missing or does nothing. `duration` replaces the timeline's, as a scroll play's preview does.
 */
export function previewAnimationCss(doc: SiteDocument, nodeId: string, timelineId: string, play: number, duration?: number): string | null {
  const timelines = isRecord(doc.animations) ? doc.animations : {};
  if (!Object.hasOwn(timelines, timelineId) || !Number.isInteger(play) || play < 0) return null;
  const name = `pb-preview-${play}`;
  const css = timelineCss(timelines[timelineId], buildTokenIndex(doc.tokens, () => {}), () => {});
  if (!css) return null;
  const timing = duration === undefined ? css : { ...css, duration };
  return `${keyframesCss(name, css)}\nhtml ${nodeSelector(nodeId)} { animation: ${animationShorthand(name, timing, '1')} !important; }`;
}
