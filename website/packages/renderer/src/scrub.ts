/**
 * Scrubbing: the plays of one cue shown still at one moment, for an editor's timeline. Each play is a paused
 * animation whose delay is its start less the moment: a paused animation with a positive delay holds its first frame
 * (`both`), and one with a negative delay shows the frame that far into the play.
 */

import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { animationShorthand, iterationCount, keyframesCss, keyframesName, timelineCss } from './animation.js';
import { isRecord } from '@portfolio-blog/document/helpers';
import { buildTokenIndex } from './css.js';
import { nodeSelector } from './escape.js';
import { playDelay, scrollSpan, staggerOffsets } from './motion.js';
import { indexChildren } from './render.js';

/** One play: the `index`-th entry of node `nodeId`'s `animations`. */
export interface PlayRef {
  nodeId: string;
  index: number;
}

/** A moment of a cue: `time` ms after its trigger, or for a scroll cue, `progress` percent of the way through its scrolling (a play runs over its link's start to end). */
export type ScrubAt = { time: number } | { progress: number };

/** The ms a percent of scrolling lasts while a scroll cue is scrubbed: progress p is p·10 ms into it. */
const SCROLL_SCRUB_MS = 10;

/**
 * The CSS that shows `plays` still at `at`: their keyframes, and per element one `animation` list of paused plays.
 * `!important`, as the preview's own rule, so it wins over a host rule holding the page still. A staggered play is
 * shown on each child at its own offset. Plays that are missing or do nothing are left out; output depends only on
 * the arguments.
 */
export function scrubAnimationCss(doc: SiteDocument, plays: readonly PlayRef[], at: ScrubAt): string {
  const ignore = () => {};
  const tokens = buildTokenIndex(doc.tokens, ignore);
  const children = indexChildren(doc, ignore);
  const timelines = isRecord(doc.animations) ? doc.animations : {};
  const keyframes = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const scroll = 'progress' in at;
  const now = scroll ? at.progress * SCROLL_SCRUB_MS : at.time;
  for (const { nodeId, index } of plays) {
    const node = isRecord(doc.nodes) && Object.hasOwn(doc.nodes, nodeId) ? doc.nodes[nodeId] : undefined;
    const play: unknown = Array.isArray(node?.animations) ? node.animations[index] : undefined;
    if (!isRecord(play) || typeof play.timelineId !== 'string' || !Object.hasOwn(timelines, play.timelineId)) continue;
    const css = timelineCss(timelines[play.timelineId], tokens, ignore);
    if (!css) continue;
    const name = keyframesName(play.timelineId);
    keyframes.set(name, keyframesCss(name, css));
    const span = scroll ? scrollSpan(isRecord(play.scroll) ? play.scroll : {}, ignore) : null;
    const timing = span ? { ...css, duration: (span[1] - span[0]) * SCROLL_SCRUB_MS, delay: 0 } : css;
    const iterations = span ? '1' : iterationCount(play.iterations, nodeId, ignore);
    const extra = span ? span[0] * SCROLL_SCRUB_MS : playDelay(play.delay, ignore);
    for (const [target, offset] of targets(nodeId, play.stagger, children)) {
      const value = `${animationShorthand(name, timing, iterations, extra + offset - now)} paused`;
      lists.set(target, [...(lists.get(target) ?? []), value]);
    }
  }
  const rules = [...lists].map(([id, values]) => `html ${nodeSelector(id)} { animation: ${values.join(', ')} !important; }`);
  return [...keyframes.values(), ...rules].join('\n');
}

/**
 * The elements a play shows on, each with its stagger offset in ms: the node itself, or with a `stagger` each of its
 * children in render order; none for a stagger that is not valid.
 */
export function playTargets(doc: SiteDocument, nodeId: string, stagger: unknown): [string, number][] {
  return targets(nodeId, stagger, indexChildren(doc, () => {}));
}

function targets(nodeId: string, stagger: unknown, children: ReadonlyMap<string, readonly { id: string }[]>): [string, number][] {
  if (stagger === undefined) return [[nodeId, 0]];
  const kids = children.get(nodeId) ?? [];
  const offsets = staggerOffsets(stagger, kids.length);
  return offsets ? kids.map((kid, i) => [kid.id, offsets[i]!]) : [];
}
