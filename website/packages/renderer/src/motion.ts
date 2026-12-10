/**
 * The animations nodes play -> per-element `animation` rules, in plain CSS.
 *
 * Each element's plays are slots in its `animation` list. A `load` play's slot is written as it is; every other
 * slot is a custom property, `--pb-m<i>`, which the element's own rule sets to `none` (overriding any value
 * inherited from an animated ancestor) and which one rule per state sets to the play: so the number of rules grows
 * with the number of plays, not with the combinations of states, and a play that stays in the list keeps running
 * while another starts or stops.
 *
 * - `hover` and `focus` plays run while their source (the node, an ancestor, or with `:has()` any other node) is
 *   hovered or has focus inside it. Hover rules also need `(hover: hover)`: on a touch screen `:hover` sticks.
 * - `in-view` plays wait for `MOTION_SCRIPT`: it marks the document `pb-in-view-ready` and each source marked
 *   `data-pb-in-view` `pb-in-view` once it has scrolled into view, and only under the first class is a play held at
 *   its first keyframe. Without the script nothing is ever held, so content is never hidden.
 * - `click` plays follow a `<button data-pb-toggle>`'s `aria-pressed`, which only the script sets: forward while
 *   pressed, then a reversed copy of the keyframes (`<name>_r`) once released.
 * - `scroll` plays follow scrolling where the browser has `animation-timeline`; elsewhere they show still, except
 *   that one over a view's `entry` plays once when the element scrolls into view, like an `in-view` play.
 * - A play with a `stagger` is played by each child of its node in turn, each `step` ms after the one before.
 *
 * Plays started by another node that is not an ancestor use `:has()`, inside `@supports selector(:has(a))`, so a
 * browser without it shows them still. When both nodes are in one component, `:has()` looks only inside the
 * component's root, so each instance's source starts its own copy. Every rule is inside `screen and (prefers-reduced-motion: no-preference)`,
 * so visitors who ask for reduced motion see no motion at all and a printed page shows everything.
 */

import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';
import { animationShorthand, iterationCount, keyframesCss, keyframesName, MAX_ANIMATION_TIME, timelineCss, type TimelineCss, type Warn } from './animation.js';
import { isLinkBlock, isRecord } from '@portfolio-blog/document/helpers';
import { formatNumber, type TokenIndex } from './css.js';
import { nodeSelector } from './escape.js';
import { LEAF_TYPES } from './nodes.js';
import type { RenderWarning } from './types.js';

type Trigger = 'load' | 'hover' | 'in-view' | 'focus' | 'click' | 'scroll';
const TRIGGERS = new Set<string>(['load', 'hover', 'in-view', 'focus', 'click', 'scroll']);
/** Most ms between one staggered child and the next; the schema allows no more. */
const MAX_STAGGER_STEP = 10_000;
const STAGGER_FROM = new Set(['first', 'last', 'center']);
const SCROLL_RANGES = new Set(['cover', 'contain', 'entry', 'exit']);

/** Where animations play: on screens, for visitors who have not asked for reduced motion. */
const MOTION_QUERY = 'screen and (prefers-reduced-motion: no-preference)';
const HAS = 'selector(:has(a))';
/** Both longhands a scroll play needs, so a browser with only a partial `animation-timeline` gets the fallback. */
const SCROLL = '((animation-timeline: view()) and (animation-range: entry 0% entry 100%))';
/** The blocks rules go in, in the order they are written: later blocks win ties. */
const BLOCKS: readonly { query: string; supports?: string }[] = [
  { query: MOTION_QUERY },
  { query: `${MOTION_QUERY} and (hover: hover)` },
  { query: MOTION_QUERY, supports: HAS },
  { query: `${MOTION_QUERY} and (hover: hover)`, supports: HAS },
  { query: MOTION_QUERY, supports: SCROLL },
  { query: MOTION_QUERY, supports: `not ${SCROLL}` },
];
/** Indexes into {@link BLOCKS}. A hover rule's block is its block without hover plus `Hover`. */
const Block = { Main: 0, Hover: 1, Has: 2, Scroll: 4, NoScroll: 5 } as const;

/** Warns that a play was skipped, and why; returns nothing, so a check can `return fail(...)`. */
type Fail = (message: string) => undefined;

/** Where a play's source is relative to the element it animates, which decides how its selector is written. */
type Relation = 'self' | 'ancestor' | 'other';

/** One play on one element, checked: what `toCss` turns into a slot. */
interface Entry {
  trigger: Trigger;
  /** The timeline's keyframes name; a second play on the same element gets `_n2`, and so on. */
  base: string;
  css: TimelineCss;
  iterations: string;
  /** Ms added to the timeline's delay: the play's own delay plus the element's stagger offset. */
  extraDelay: number;
  /** The source's selector, and where it is. */
  source: string;
  relation: Relation;
  /**
   * For an `other` source in the same component as the target, the selector of the component's root: each instance
   * renders its own copy of both, and `:has()` looks in that copy only, so one instance's button plays its own copy.
   */
  scope?: string;
  scroll?: { timeline: string; range: string; entry: boolean };
}

/** One element's slots, with the keyframes name each plays. */
interface Slot {
  entry: Entry;
  name: string;
  property: string;
}

/**
 * The `animation` rules for every node on a page, and the keyframes they use (each written once, in the order the
 * page first uses them). `add` only collects, node by node, children before their parents as the page renders; the
 * rules are written by `toCss`, once every staggering parent has given its children their plays. Output depends
 * only on the document and the order nodes are added, which the renderer keeps deterministic.
 */
export class MotionSheet {
  private readonly timelines = new Map<string, TimelineCss | null>();
  /** Each animated element's plays: those its staggering parent gives it, then its own, which win. */
  private readonly targets = new Map<string, { inherited: Entry[]; own: Entry[] }>();
  private readonly added = new Set<string>();
  private readonly warnings = new Map<string, RenderWarning[]>();
  /** Sources of `in-view` plays and of scroll plays that fall back to one: marked `data-pb-in-view` for the script. */
  readonly inView = new Set<string>();
  /** Buttons that start `click` plays: marked `data-pb-toggle` for the script. */
  readonly toggles = new Set<string>();

  constructor(
    private readonly doc: SiteDocument,
    private readonly tokens: TokenIndex,
    /** Each parent's children, in the order they render. */
    private readonly children: ReadonlyMap<string, readonly Node[]>,
    /** The ids of the nodes the page renders: a play started by any other node never could start. */
    private readonly onPage: ReadonlySet<string>,
  ) {}

  private get nodes(): SiteDocument['nodes'] {
    return isRecord(this.doc.nodes) ? this.doc.nodes : {};
  }

  /** Whether the page needs `MOTION_SCRIPT`: it has an `in-view` or `click` play, or a scroll play that may fall back to one. */
  get needsScript(): boolean {
    return this.inView.size > 0 || this.toggles.size > 0;
  }

  /** Collects `node`'s plays. A node already added (a component shown twice) adds nothing. */
  add(node: Node): void {
    const list: unknown = node.animations;
    if (list === undefined || this.added.has(node.id)) return;
    this.added.add(node.id);
    const warnings: RenderWarning[] = [];
    this.warnings.set(node.id, warnings);
    const warn: Warn = (warning) => warnings.push(warning);
    if (!Array.isArray(list)) {
      warn({ code: 'invalid-animation', message: 'animations must be a list of { timelineId, trigger } entries.', nodeId: node.id });
      return;
    }
    for (const play of list as unknown[]) this.addPlay(node, play, warn);
  }

  /** The warnings about `nodeId`'s plays, once: the renderer reports them where the node renders. */
  takeWarnings(nodeId: string): RenderWarning[] {
    const warnings = this.warnings.get(nodeId) ?? [];
    this.warnings.delete(nodeId);
    return warnings;
  }

  private addPlay(node: Node, play: unknown, warn: Warn): void {
    const fail: Fail = (message) => void warn({ code: 'invalid-animation', message: `${message}; it was skipped.`, nodeId: node.id });
    if (!isRecord(play) || typeof play.timelineId !== 'string' || !TRIGGERS.has(String(play.trigger))) {
      return fail('An animation needs a timelineId and a trigger (load, hover, in-view, focus, click or scroll)');
    }
    const css = this.timeline(play.timelineId, node.id, warn);
    if (!css) return;
    const trigger = play.trigger as Trigger;
    const base = { trigger, base: keyframesName(play.timelineId), css };
    if (trigger === 'scroll') return this.addScroll(node, play, base, warn, fail);
    const source = trigger === 'load' ? node : this.source(node, play.triggerNodeId, trigger, fail);
    if (!source) return;
    if (this.acrossComponents(source.id, node.id)) {
      warn({ code: 'invalid-animation', message: `An animation is started by "${source.id}" in another component, so every copy of it starts every copy of this one.`, nodeId: node.id });
    }
    const iterations = iterationCount(play.iterations, node.id, warn);
    const extraDelay = playDelay(play.delay, () => warn({ code: 'invalid-animation', message: `An animation's delay must be a number of ms from -${MAX_ANIMATION_TIME} to ${MAX_ANIMATION_TIME}; 0 was used.`, nodeId: node.id }));
    const entry = { ...base, iterations, extraDelay, source: nodeSelector(source.id) };
    if (play.stagger === undefined) this.push(node.id, 'own', { ...entry, ...this.where(source.id, node.id) });
    else {
      const offsets = this.staggerOffsets(node, play.stagger, fail);
      if (!offsets) return;
      for (const [child, offset] of offsets) {
        this.push(child.id, 'inherited', { ...entry, extraDelay: entry.extraDelay + offset, ...this.where(source.id, child.id) });
      }
    }
    if (trigger === 'in-view') this.inView.add(source.id);
    if (trigger === 'click') this.toggles.add(source.id);
  }

  /** The CSS of timeline `id`, worked out once; null when it is missing or does nothing (with a warning). */
  private timeline(id: string, nodeId: string, warn: Warn): TimelineCss | null {
    const timelines = isRecord(this.doc.animations) ? this.doc.animations : {};
    if (!Object.hasOwn(timelines, id)) {
      warn({ code: 'missing-timeline', message: `Animation references missing timeline "${id}"; it was skipped.`, nodeId });
      return null;
    }
    if (!this.timelines.has(id)) this.timelines.set(id, timelineCss(timelines[id], this.tokens, warn, nodeId));
    return this.timelines.get(id)!;
  }

  /** The node whose state starts a play: `triggerNodeId`, or the node itself. A click's must render as a `<button>`. */
  private source(node: Node, id: unknown, trigger: Trigger, fail: Fail): Node | undefined {
    const nodes = this.nodes;
    const found = id === undefined ? node : typeof id === 'string' && Object.hasOwn(nodes, id) && isRecord(nodes[id]) ? nodes[id] : undefined;
    if (!found) return fail(`An animation is started by node "${String(id)}", which does not exist`);
    if (!this.onPage.has(found.id)) return fail(`An animation is started by node "${found.id}", which is not on this page`);
    const problem = trigger === 'click' ? this.clickProblem(found) : null;
    if (problem) return fail(`A click animation must be started by a button without a link, and "${found.id}" ${problem}`);
    return found;
  }

  /** Why `node` does not render as a `<button>`, or null. */
  private clickProblem(node: Node): string | null {
    if (node.type !== 'button') return 'is not a button';
    const href = isRecord(node.properties) ? node.properties.href : undefined;
    if (href !== undefined && href !== '') return 'is a link';
    return this.ancestors(node.id).some(isLinkBlock) ? 'is inside a link block' : null;
  }

  /** The nodes above `id`, nearest first, stopping at a page, a missing parent or a cycle. */
  private ancestors(id: string): Node[] {
    const nodes = this.nodes;
    const found: Node[] = [];
    const seen = new Set([id]);
    let parentId = Object.hasOwn(nodes, id) ? nodes[id]?.parentId : undefined;
    while (typeof parentId === 'string' && !seen.has(parentId) && Object.hasOwn(nodes, parentId) && isRecord(nodes[parentId])) {
      seen.add(parentId);
      found.push(nodes[parentId]);
      parentId = nodes[parentId].parentId;
    }
    return found;
  }

  /** Where the source is relative to the target, and for another node of the target's component, that component's root. */
  private where(sourceId: string, targetId: string): Pick<Entry, 'relation' | 'scope'> {
    if (sourceId === targetId) return { relation: 'self' };
    const above = this.ancestors(targetId);
    if (above.some((node) => node.id === sourceId)) return { relation: 'ancestor' };
    const root = this.componentRoot(targetId, above);
    return root !== undefined && root === this.componentRoot(sourceId) ? { relation: 'other', scope: nodeSelector(root) } : { relation: 'other' };
  }

  /** Whether `targetId` is in a component and `sourceId` in another: no copy of one is tied to a copy of the other. */
  private acrossComponents(sourceId: string, targetId: string): boolean {
    const target = this.componentRoot(targetId);
    const source = this.componentRoot(sourceId);
    return target !== undefined && source !== undefined && source !== target;
  }

  /** The root of the component node `id` belongs to (`above` are its ancestors), or undefined when it is on a page. */
  private componentRoot(id: string, above: readonly Node[] = this.ancestors(id)): string | undefined {
    const top = above.length > 0 ? above[above.length - 1] : this.nodes[id];
    return top?.parentId === null ? top.id : undefined;
  }

  /** Each child of `node` in render order, with the ms it starts after the first; undefined (with a warning) when there are none. */
  private staggerOffsets(node: Node, stagger: unknown, fail: Fail): [Node, number][] | undefined {
    const children = LEAF_TYPES.has(node.type) ? [] : this.children.get(node.id) ?? [];
    const offsets = staggerOffsets(stagger, children.length);
    if (!offsets) return fail(`A stagger needs a step from 0 to ${MAX_STAGGER_STEP} ms, from the first, last or center child`);
    if (children.length === 0) return fail('A stagger plays over the children of a container, and this node has none (an instance shows its component\'s)');
    return children.map((child, i) => [child, offsets[i]!]);
  }

  /** A scroll play: its timeline and range, and whether it falls back to playing once in view. */
  private addScroll(node: Node, play: Record<string, unknown>, base: Pick<Entry, 'trigger' | 'base' | 'css'>, warn: Warn, fail: Fail): void {
    const link = play.scroll;
    if (!isRecord(link) || (link.source !== 'view' && link.source !== 'page')) return fail('A scroll animation needs a scroll link from the view or the page');
    if (['iterations', 'delay', 'triggerNodeId', 'stagger'].some((key) => play[key] !== undefined)) {
      warn({ code: 'invalid-animation', message: 'A scroll animation follows scrolling, so its iterations, delay, triggerNodeId and stagger were ignored.', nodeId: node.id });
    }
    const [start, end] = scrollSpan(link, () => warn({ code: 'invalid-animation', message: 'A scroll link\'s start must be less than its end, both from 0 to 100; 0 and 100 were used.', nodeId: node.id }));
    const [from, to] = [`${formatNumber(start)}%`, `${formatNumber(end)}%`];
    const view = link.source === 'view';
    const range = view && SCROLL_RANGES.has(String(link.range)) ? String(link.range) : 'cover';
    const scroll = view
      ? { timeline: 'view()', range: `${range} ${from} ${range} ${to}`, entry: range === 'entry' }
      : { timeline: 'scroll(root block)', range: link.start === undefined && link.end === undefined ? 'normal' : `${from} ${to}`, entry: false };
    this.push(node.id, 'own', { ...base, iterations: '1', extraDelay: 0, source: nodeSelector(node.id), relation: 'self', scroll });
    if (scroll.entry) this.inView.add(node.id);
  }

  private push(targetId: string, kind: 'inherited' | 'own', entry: Entry): void {
    const target = this.targets.get(targetId) ?? { inherited: [], own: [] };
    this.targets.set(targetId, target);
    target[kind].push(entry);
  }

  /**
   * The keyframes, then the rules, grouped in their blocks. Empty when nothing on the page animates. `page`, the
   * selector of the page's `<main>`, puts every element and source under it: the site header and footer show copies
   * of components with the same node ids, which do not play, and must not be held at a first keyframe either.
   */
  toCss(page?: string): string {
    if (this.targets.size === 0) return '';
    const keyframes = new Map<string, string>();
    const blocks: string[][] = BLOCKS.map(() => []);
    const under = page === undefined ? '' : `${page} `;
    for (const [id, target] of this.targets) {
      const slots = this.slots([...target.inherited, ...target.own], keyframes);
      writeSlots(nodeSelector(id), under, slots, blocks, keyframes);
    }
    return [...keyframes.values(), ...blocks.flatMap((rules, i) => (rules.length === 0 ? [] : [blockCss(BLOCKS[i]!, rules)]))].join('\n');
  }

  /**
   * Names each play's keyframes. Browsers match the entries of a changed `animation` list to running animations by
   * name, so an element playing a timeline twice (on load and on hover, say) would have the hover take over the
   * running play and restart the other. Each later play therefore gets keyframes of its own, `<name>_n2` and so on,
   * which `keyframesName` never produces (`n` is not a hex digit).
   */
  private slots(entries: readonly Entry[], keyframes: Map<string, string>): Slot[] {
    const plays = new Map<string, number>();
    return entries.map((entry, i) => {
      const play = (plays.get(entry.base) ?? 0) + 1;
      plays.set(entry.base, play);
      const name = play === 1 ? entry.base : `${entry.base}_n${play}`;
      if (!keyframes.has(name)) keyframes.set(name, keyframesCss(name, entry.css));
      return { entry, name, property: `--pb-m${i}` };
    });
  }
}

/** A scroll link's start and end percents: 0 and 100 when left out, and both (after calling `bad`) when not valid. */
export function scrollSpan(link: Record<string, unknown>, bad: () => void): [number, number] {
  const percent = (value: unknown, fallback: number) => (value === undefined ? fallback : typeof value === 'number' && value >= 0 && value <= 100 ? value : Number.NaN);
  const [start, end] = [percent(link.start, 0), percent(link.end, 100)];
  if (start < end) return [start, end];
  bad();
  return [0, 100];
}

/** A play's own `delay` in ms, or 0 (after calling `bad`) when it is not a number within the limit. */
export function playDelay(delay: unknown, bad: () => void): number {
  if (delay === undefined) return 0;
  if (typeof delay === 'number' && Number.isFinite(delay) && Math.abs(delay) <= MAX_ANIMATION_TIME) return delay;
  bad();
  return 0;
}

/**
 * The ms each of `count` children starts after the first under `stagger`, in render order and rounded to the ms; null
 * when `stagger` is not a step from 0 to {@link MAX_STAGGER_STEP} from the first, last or center child.
 */
export function staggerOffsets(stagger: unknown, count: number): number[] | null {
  const step = isRecord(stagger) ? stagger.step : undefined;
  const from = isRecord(stagger) ? stagger.from ?? 'first' : undefined;
  if (typeof step !== 'number' || !(step >= 0 && step <= MAX_STAGGER_STEP) || !STAGGER_FROM.has(String(from))) return null;
  const last = count - 1;
  const position = (i: number) => (from === 'last' ? last - i : from === 'center' ? Math.abs(i - last / 2) : i);
  return Array.from({ length: count }, (_, i) => Math.round(position(i) * step));
}

/** `rules` inside their block's media query, and its `@supports` condition if it has one. */
function blockCss(block: (typeof BLOCKS)[number], rules: readonly string[]): string {
  const indent = block.supports ? '    ' : '  ';
  const body = rules.map((rule) => `${indent}${rule}`).join('\n');
  return `@media ${block.query} {\n${block.supports ? `  @supports ${block.supports} {\n${body}\n  }` : body}\n}`;
}

/**
 * `state` on a play's source, as a selector for its target `x`: on the target itself, on an ancestor (a descendant
 * selector), or on any other node (`:has()`, on `:root`, or on the root of the component both are in, so that each
 * instance plays its own copy). `ready` puts the whole selector under the in-view script's mark, and `under` (the
 * page's selector and a space, or nothing) puts the source and the target in the page.
 */
function when(x: string, under: string, entry: Entry, state: string, ready = false): string {
  if (entry.relation === 'other') {
    if (entry.scope === undefined) return `${ready ? '.pb-in-view-ready' : ':root'}:has(${under}${entry.source}${state}) ${under}${x}`;
    return `${ready ? '.pb-in-view-ready ' : ''}${under}${entry.scope}:has(${entry.source}${state})${entry.scope === x ? '' : ` ${x}`}`;
  }
  return `${ready ? '.pb-in-view-ready ' : ''}${under}${entry.relation === 'self' ? `${x}${state}` : `${entry.source}${state} ${x}`}`;
}

/**
 * Writes one element's rules: just its `animation` list when every play is on load, its slots otherwise. `under` is
 * the page's selector and a space, or nothing (see `toCss`).
 */
function writeSlots(x: string, under: string, slots: readonly Slot[], blocks: string[][], keyframes: Map<string, string>): void {
  const play = (slot: Slot) => animationShorthand(slot.name, slot.entry.css, slot.entry.iterations, slot.entry.extraDelay);
  const stateful = slots.filter((slot) => slot.entry.trigger !== 'load');
  const list = slots.map((slot) => (slot.entry.trigger === 'load' ? play(slot) : `var(${slot.property})`)).join(', ');
  blocks[Block.Main]!.push(`${under}${x} { ${[...stateful.map((slot) => `${slot.property}: none`), `animation: ${list}`].join('; ')}; }`);
  for (const slot of stateful) {
    const { entry, property } = slot;
    const has = entry.relation === 'other' ? Block.Has : Block.Main;
    const rule = (block: number, selector: string, value: string) => blocks[block]!.push(`${selector} { ${property}: ${value}; }`);
    if (entry.trigger === 'hover') rule(has + Block.Hover, when(x, under, entry, ':hover'), play(slot));
    if (entry.trigger === 'focus') rule(has, when(x, under, entry, ':focus-within'), play(slot));
    if (entry.trigger === 'in-view') {
      rule(has, `.pb-in-view-ready ${under}${x}`, `${play(slot)} paused`);
      rule(has, when(x, under, entry, '.pb-in-view', true), play(slot));
    }
    if (entry.trigger === 'click') {
      rule(has, when(x, under, entry, '[aria-pressed="true"]'), play(slot));
      // Infinite plays have no way back: released, they stop.
      if (entry.iterations !== 'infinite') {
        const reverse = `${slot.name}_r`;
        if (!keyframes.has(reverse)) keyframes.set(reverse, keyframesCss(reverse, entry.css));
        rule(has, when(x, under, entry, '[data-pb-toggled][aria-pressed="false"]'), animationShorthand(reverse, entry.css, entry.iterations, entry.extraDelay, 'reverse'));
      }
    }
  }
  writeScroll(under + x, slots, blocks);
}

/**
 * The scroll slots of one element, where the browser can link animations to scrolling: each slot runs once, with
 * no delay, over its range (a time duration on a scroll timeline becomes the whole range), and the timeline and
 * range lists line up with the element's slots. Elsewhere a view play over `entry` plays once in view, for the
 * timeline's own duration and delay, and the rest stay still.
 */
function writeScroll(x: string, slots: readonly Slot[], blocks: string[][]): void {
  const scrolling = slots.filter((slot) => slot.entry.scroll);
  if (scrolling.length === 0) return;
  const values = scrolling.map((slot) => `${slot.property}: ${animationShorthand(slot.name, { ...slot.entry.css, delay: 0 }, '1')}`);
  const timelines = slots.map((slot) => slot.entry.scroll?.timeline ?? 'auto').join(', ');
  const ranges = slots.map((slot) => slot.entry.scroll?.range ?? 'normal').join(', ');
  blocks[Block.Scroll]!.push(`${x} { ${values.join('; ')}; animation-timeline: ${timelines}; animation-range: ${ranges}; }`);
  for (const slot of scrolling.filter((each) => each.entry.scroll!.entry)) {
    const play = animationShorthand(slot.name, slot.entry.css, '1');
    blocks[Block.NoScroll]!.push(`.pb-in-view-ready ${x} { ${slot.property}: ${play} paused; }`);
    blocks[Block.NoScroll]!.push(`.pb-in-view-ready ${x}.pb-in-view { ${slot.property}: ${play}; }`);
  }
}
