/**
 * Timelines -> CSS `@keyframes`, and the animations nodes play -> per-node `animation` rules.
 *
 * Everything is plain CSS. `load` animations run when the element appears and `hover` ones while the pointer is
 * on it. `in-view` ones wait for {@link IN_VIEW_SCRIPT}: it marks the document `pb-in-view-ready` and each element
 * `pb-in-view` once it has scrolled into view, and only under the first class is an animation held at its first
 * keyframe. Without the script (JavaScript off, or a host that does not load it) nothing is ever held, so content
 * is never hidden. Every rule is inside `screen and (prefers-reduced-motion: no-preference)`, so visitors who ask
 * for reduced motion see no motion at all and a printed page shows everything; hover rules also need
 * `(hover: hover)`.
 *
 * Keyframe properties are allow-listed and their values go through the same checks as node styles
 * (`resolveDeclaration`), so a keyframe cannot inject CSS any more than a style can.
 */

import type { Node, NodeAnimation, SiteDocument, ThemeTokens, Timeline } from '@portfolio-blog/schema-ts';
import { buildTokenIndex, formatNumber, resolveDeclaration, toKebab, type TokenIndex } from './css.js';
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `easing` as the renderer writes it, or why it cannot: a keyword, `cubic-bezier()` with x values from 0 to 1, or
 * `steps()`. The result is rebuilt from the parsed numbers, never copied from the input.
 */
export function parseEasing(easing: unknown): { ok: true; css: string } | { ok: false; reason: string } {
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

function keyframeDeclaration(rawProperty: string, value: unknown, tokens: TokenIndex): { ok: true; css: string } | { ok: false; reason: string } {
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

/** A timeline turned into CSS: its `@keyframes` block, and the timing the `animation` shorthand needs. */
export interface TimelineCss {
  keyframes: string;
  /** `<duration> <easing> <delay>`, e.g. `600ms ease-out 0ms`. */
  timing: string;
}

type Warn = (warning: RenderWarning) => void;

/** The keyframe blocks of a timeline (`[percent, declarations]`, by time), or null when it says nothing usable. */
function keyframeBlocks(timeline: Record<string, unknown>, tokens: TokenIndex, warn: Warn, nodeId: string | undefined): [number, string[]][] | null {
  const id = String(timeline.id);
  const byPercent = new Map<number, Map<string, string>>();
  const frames = Array.isArray(timeline.keyframes) ? timeline.keyframes : [];
  let hasProperties = false;
  for (const frame of frames as unknown[]) {
    if (!isRecord(frame) || !isRecord(frame.properties)) continue;
    const time = frame.time;
    const entries = Object.entries(frame.properties);
    if (entries.length > 0) hasProperties = true;
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > 1) {
      if (entries.length > 0) warn({ code: 'invalid-animation', message: `Timeline "${id}": a keyframe's time must be from 0 to 1; it was skipped.`, nodeId });
      continue;
    }
    const percent = Math.round(time * 100_000) / 1000;
    const declarations = byPercent.get(percent) ?? new Map<string, string>();
    for (const [property, value] of entries) {
      const result = keyframeDeclaration(property, value, tokens);
      // Later keyframes at the same time win, property by property, as later style entries do.
      if (result.ok) declarations.set(toKebab(property.trim()), result.css);
      else warn({ code: 'invalid-animation', message: `Timeline "${id}": a keyframe value was skipped: ${result.reason}.`, nodeId });
    }
    if (declarations.size > 0) byPercent.set(percent, declarations);
  }
  const type = timeline.type;
  if (!hasProperties && typeof type === 'string' && Object.hasOwn(PRESET_KEYFRAMES, type)) {
    return PRESET_KEYFRAMES[type as keyof typeof PRESET_KEYFRAMES].map(([percent, declarations]) => [percent, [...declarations]]);
  }
  if (byPercent.size === 0) return null;
  return [...byPercent.entries()].sort(([a], [b]) => a - b).map(([percent, declarations]) => [percent, [...declarations.values()]]);
}

/** A time in ms within ±{@link MAX_ANIMATION_TIME}, or `fallback` with a warning. */
function timeMs(value: unknown, fallback: number, label: string, min: number, id: string, warn: Warn, nodeId: string | undefined): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= MAX_ANIMATION_TIME) return value;
  warn({ code: 'invalid-animation', message: `Timeline "${id}": the ${label} must be a number of ms from ${min} to ${MAX_ANIMATION_TIME}; ${fallback}ms was used.`, nodeId });
  return fallback;
}

/**
 * The CSS for one timeline under `name`, or null (with a warning) when it has no keyframes to play. A bad
 * duration, delay or easing falls back to the default with a warning instead.
 */
export function timelineCss(timeline: unknown, name: string, tokens: TokenIndex, warn: Warn, nodeId?: string): TimelineCss | null {
  if (!isRecord(timeline)) return null;
  const id = String(timeline.id);
  const blocks = keyframeBlocks(timeline, tokens, warn, nodeId);
  if (!blocks) {
    warn({ code: 'invalid-animation', message: `Timeline "${id}" has no keyframes with properties to animate, so it does nothing.`, nodeId });
    return null;
  }
  const duration = timeMs(timeline.duration, DEFAULT_ANIMATION_DURATION, 'duration', 0, id, warn, nodeId);
  const delay = timeMs(timeline.delay, 0, 'delay', -MAX_ANIMATION_TIME, id, warn, nodeId);
  let easing = 'ease';
  if (timeline.easing !== undefined) {
    const parsed = parseEasing(timeline.easing);
    if (parsed.ok) easing = parsed.css;
    else warn({ code: 'invalid-animation', message: `Timeline "${id}": easing ${parsed.reason}; ease was used.`, nodeId });
  }
  const body = blocks.map(([percent, declarations]) => `  ${formatNumber(percent)}% { ${declarations.join('; ')}; }`).join('\n');
  return {
    keyframes: `@keyframes ${name} {\n${body}\n}`,
    timing: `${formatNumber(duration)}ms ${easing} ${formatNumber(delay)}ms`,
  };
}

/** `iterations` as CSS, or 1 with a warning when it is not a whole number from 1 to 1000 or `infinite`. */
function iterationCount(animation: NodeAnimation, nodeId: string, warn: Warn): string {
  const value: unknown = animation.iterations;
  if (value === undefined) return '1';
  if (value === 'infinite') return 'infinite';
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ANIMATION_ITERATIONS) return String(value);
  warn({ code: 'invalid-animation', message: `Animation iterations must be a whole number from 1 to ${MAX_ANIMATION_ITERATIONS} or "infinite"; it plays once.`, nodeId });
  return '1';
}

/** The `animation` shorthand for one play of a timeline. `both` holds the first frame during the delay and the last after. */
export function animationShorthand(name: string, css: TimelineCss, iterations: string): string {
  return `${name} ${css.timing} ${iterations} both`;
}

const TRIGGERS = new Set(['load', 'hover', 'in-view']);

/** Where animations play: on screens, for visitors who have not asked for reduced motion. */
const MOTION_QUERY = 'screen and (prefers-reduced-motion: no-preference)';

interface Entry {
  trigger: NodeAnimation['trigger'];
  animation: string;
}

/**
 * The `animation` rules for every node on a page, and the keyframes they use (each written once, in the order the
 * page first uses them). Output depends only on the document and the order nodes are added, which the renderer
 * keeps deterministic.
 */
export class MotionSheet {
  private readonly keyframes = new Map<string, TimelineCss | null>();
  private readonly rules: string[] = [];
  /** Rules for hovered states, kept apart so they only apply where a pointer can hover (not after a tap). */
  private readonly hoverRules: string[] = [];
  private readonly nodes = new Set<string>();
  /** Nodes with an `in-view` animation: they get `data-pb-in-view`, which the script looks for. */
  readonly inView = new Set<string>();

  constructor(
    private readonly doc: SiteDocument,
    private readonly tokens: TokenIndex,
  ) {}

  /** Adds the rules for `node`'s animations. A node already added (a component shown twice) adds nothing. */
  add(node: Node, warn: Warn): void {
    const list: unknown = node.animations;
    if (list === undefined || this.nodes.has(node.id)) return;
    this.nodes.add(node.id);
    if (!Array.isArray(list)) {
      warn({ code: 'invalid-animation', message: 'animations must be a list of { timelineId, trigger } entries.', nodeId: node.id });
      return;
    }
    const entries: Entry[] = [];
    const plays = new Map<string, number>();
    for (const animation of list as unknown[]) {
      const entry = this.entry(animation, node.id, warn, plays);
      if (entry) entries.push(entry);
    }
    if (entries.length === 0) return;
    if (entries.some((entry) => entry.trigger === 'in-view')) this.inView.add(node.id);
    this.addRules(nodeSelector(node.id), entries);
  }

  /**
   * One animation's entry. `plays` counts the node's plays of each timeline so far: browsers match the entries of a
   * changed `animation` list to running animations by name, so a timeline the node plays twice (on load and on
   * hover, say) would have a hover take over the running play and restart the other. Each later play therefore gets
   * keyframes of its own, `<name>_n2` and so on, which `keyframesName` never produces (`n` is not a hex digit).
   */
  private entry(animation: unknown, nodeId: string, warn: Warn, plays: Map<string, number>): Entry | null {
    if (!isRecord(animation) || typeof animation.timelineId !== 'string' || !TRIGGERS.has(String(animation.trigger))) {
      warn({ code: 'invalid-animation', message: 'An animation needs a timelineId and a trigger (load, hover or in-view); it was skipped.', nodeId });
      return null;
    }
    const { timelineId } = animation;
    const timelines = isRecord(this.doc.animations) ? this.doc.animations : {};
    if (!Object.hasOwn(timelines, timelineId)) {
      warn({ code: 'missing-timeline', message: `Animation references missing timeline "${timelineId}"; it was skipped.`, nodeId });
      return null;
    }
    const base = keyframesName(timelineId);
    const play = (plays.get(base) ?? 0) + 1;
    plays.set(base, play);
    if (!this.keyframes.has(base)) this.keyframes.set(base, timelineCss(timelines[timelineId], base, this.tokens, warn, nodeId));
    if (!this.keyframes.get(base)) return null;
    const name = play === 1 ? base : `${base}_n${play}`;
    // The copy says nothing the first play has not already warned about.
    if (!this.keyframes.has(name)) this.keyframes.set(name, timelineCss(timelines[timelineId], name, this.tokens, () => {}));
    const css = this.keyframes.get(name)!;
    const typed = animation as unknown as NodeAnimation;
    return { trigger: typed.trigger, animation: animationShorthand(name, css, iterationCount(typed, nodeId, warn)) };
  }

  /**
   * One rule per state the node can be in. Every rule lists all the animations playing in that state, in the
   * node's order: `animation` replaces the whole list, and an animation that stays in it keeps running, so a load
   * animation is not restarted by a hover. Selectors get more specific as states combine, so exactly one wins; where
   * the hover rules do not apply (touch screens), the rule for the same state without hover is the one that wins.
   */
  private addRules(selector: string, entries: readonly Entry[]): void {
    const rule = (state: string, triggers: readonly Entry['trigger'][], hold: boolean) => {
      const playing = entries.filter((entry) => triggers.includes(entry.trigger));
      if (playing.length === 0) return;
      const declarations = [`animation: ${playing.map((entry) => entry.animation).join(', ')}`];
      if (hold) declarations.push(`animation-play-state: ${playing.map((entry) => (entry.trigger === 'in-view' ? 'paused' : 'running')).join(', ')}`);
      (triggers.includes('hover') ? this.hoverRules : this.rules).push(`${state} { ${declarations.join('; ')}; }`);
    };
    const hasHover = entries.some((entry) => entry.trigger === 'hover');
    rule(selector, ['load'], false);
    if (hasHover) rule(`${selector}:hover`, ['load', 'hover'], false);
    if (!entries.some((entry) => entry.trigger === 'in-view')) return;
    const ready = `.pb-in-view-ready ${selector}`;
    rule(ready, ['load', 'in-view'], true);
    if (hasHover) rule(`${ready}:hover`, ['load', 'in-view', 'hover'], true);
    rule(`${ready}.pb-in-view`, ['load', 'in-view'], false);
    if (hasHover) rule(`${ready}.pb-in-view:hover`, ['load', 'in-view', 'hover'], false);
  }

  /**
   * The keyframes, then the rules. Only on screens: a printed page shows every element as it is, not paused at a
   * first keyframe it never scrolled past. Hover rules also need a pointer that hovers: on a touch screen `:hover`
   * sticks after a tap.
   */
  toCss(): string {
    if (this.rules.length === 0 && this.hoverRules.length === 0) return '';
    const keyframes = [...this.keyframes.values()].flatMap((css) => (css ? [css.keyframes] : []));
    const block = (query: string, rules: string[]) => (rules.length === 0 ? [] : [`@media ${query} {\n${rules.map((rule) => `  ${rule}`).join('\n')}\n}`]);
    return [
      ...keyframes,
      ...block(MOTION_QUERY, this.rules),
      ...block(`${MOTION_QUERY} and (hover: hover)`, this.hoverRules),
    ].join('\n');
  }
}

/**
 * The preview of one timeline on one node, for an editor: the timeline's keyframes and a rule that plays them on
 * the node now, once, whatever its trigger. `!important`, so it wins over a host's own rule that holds the page's
 * animations still. Each `play` number gets keyframes of its own name, so a new play restarts the animation. Null
 * when the timeline is missing or does nothing.
 */
export function previewAnimationCss(doc: SiteDocument, nodeId: string, timelineId: string, play: number): string | null {
  const timelines = isRecord(doc.animations) ? doc.animations : {};
  if (!Object.hasOwn(timelines, timelineId) || !Number.isInteger(play) || play < 0) return null;
  const name = `pb-preview-${play}`;
  const css = timelineCss(timelines[timelineId], name, buildTokenIndex(doc.tokens, () => {}), () => {});
  if (!css) return null;
  return `${css.keyframes}\nhtml ${nodeSelector(nodeId)} { animation: ${animationShorthand(name, css, '1')} !important; }`;
}
