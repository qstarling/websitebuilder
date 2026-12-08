/**
 * @fileoverview Timelines (the document's `animations`) and the nodes that play them (`Node.animations`).
 *
 * Every helper is pure and returns a new document; none of them validate. A node that names a timeline the
 * document does not have is not invalid, the way a model naming a missing scene is not: the renderer skips the
 * animation with a warning, and `getAnimationReferenceIssues` lists such references for an editor to show.
 */

import type { AnimationTrigger, AnimationType, Node, NodeAnimation, ScrollLink, SiteDocument, Stagger, Timeline } from '@portfolio-blog/schema-ts';
import { createUniqueId } from './ids.js';
import { pointer } from './pointer.js';
import { getChildren } from './tree.js';

/** One reason a document's animations are not what they claim, with a JSON pointer to the value. */
export interface AnimationReferenceIssue {
  path: string;
  message: string;
  nodeId: string;
}

/** How long a new timeline plays, in ms, until the user changes it. */
export const DEFAULT_TIMELINE_DURATION = 600;

/** The timeline with key `id`, if the document has one. Own keys only, so `constructor` never finds the prototype's. */
export function getTimeline(doc: SiteDocument, id: string): Timeline | undefined {
  return Object.hasOwn(doc.animations, id) ? doc.animations[id] : undefined;
}

/** Whether the document has a timeline with key `id`. */
export function hasTimeline(doc: SiteDocument, id: string): boolean {
  return getTimeline(doc, id) !== undefined;
}

/**
 * The keyframes a new timeline of `type` starts with. A preset (fade, slide, scale, rotate) has one empty keyframe,
 * which the renderer fills in with the preset's own motion; a custom one starts as a fade the user can edit.
 */
export function defaultKeyframes(type: AnimationType): Timeline['keyframes'] {
  return type === 'custom'
    ? [{ time: 0, properties: { opacity: 0 } }, { time: 1, properties: { opacity: 1 } }]
    : [{ time: 0, properties: {} }];
}

/** Adds a timeline of `type`, with {@link defaultKeyframes}. */
export function addTimeline(doc: SiteDocument, type: AnimationType): { document: SiteDocument; timeline: Timeline } {
  const id = createUniqueId(type, (candidate) => Object.hasOwn(doc.animations, candidate));
  const timeline: Timeline = { id, type, keyframes: defaultKeyframes(type), duration: DEFAULT_TIMELINE_DURATION, delay: 0, easing: 'ease-out' };
  return { document: { ...doc, animations: { ...doc.animations, [id]: timeline } }, timeline };
}

/**
 * Applies `patch` to one timeline. Fields set to `undefined` are removed; the id cannot change. Returns the
 * document unchanged when there is no such timeline.
 */
export function updateTimeline(doc: SiteDocument, id: string, patch: Partial<Omit<Timeline, 'id'>>): SiteDocument {
  const timeline = getTimeline(doc, id);
  if (!timeline) return doc;
  const next: Record<string, unknown> = { ...timeline, ...patch, id };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  return { ...doc, animations: { ...doc.animations, [id]: next as Timeline } };
}

/** A copy of `node` with `animations` replaced, or removed when it is empty. */
function withNodeAnimations(node: Node, animations: readonly NodeAnimation[]): Node {
  const { animations: _old, ...rest } = node;
  return animations.length === 0 ? rest : { ...rest, animations: [...animations] };
}

/** Sets the animations a node plays (an empty list removes the field). Unchanged when there is no such node. */
export function setNodeAnimations(doc: SiteDocument, nodeId: string, animations: readonly NodeAnimation[]): SiteDocument {
  if (!Object.hasOwn(doc.nodes, nodeId)) return doc;
  return { ...doc, nodes: { ...doc.nodes, [nodeId]: withNodeAnimations(doc.nodes[nodeId]!, animations) } };
}

/** The ids of the nodes that play timeline `id`, sorted. */
export function nodesUsingTimeline(doc: SiteDocument, id: string): string[] {
  return Object.values(doc.nodes)
    .filter((node) => (node.animations ?? []).some((animation) => animation.timelineId === id))
    .map((node) => node.id)
    .sort();
}

/** Removes a timeline and every node's reference to it, so no node is left naming a timeline that is gone. */
export function removeTimeline(doc: SiteDocument, id: string): SiteDocument {
  const animations = { ...doc.animations };
  delete animations[id];
  const users = new Set(nodesUsingTimeline(doc, id));
  if (users.size === 0) return { ...doc, animations };
  const nodes = Object.fromEntries(
    Object.entries(doc.nodes).map(([key, node]) => [
      key,
      users.has(key) ? withNodeAnimations(node, (node.animations ?? []).filter((animation) => animation.timelineId !== id)) : node,
    ]),
  );
  return { ...doc, animations, nodes };
}

// =============================================================================
// One play's settings
// =============================================================================

/** The fields one play can have besides its timeline and trigger. */
type PlayField = 'delay' | 'triggerNodeId' | 'stagger' | 'scroll';

/** Sets, or with `undefined` removes, one field of the node's `index`th play. Unchanged when there is no such play. */
function setPlayField<K extends PlayField>(doc: SiteDocument, nodeId: string, index: number, key: K, value: NodeAnimation[K] | undefined): SiteDocument {
  const animations = Object.hasOwn(doc.nodes, nodeId) ? doc.nodes[nodeId]!.animations ?? [] : [];
  if (!animations[index]) return doc;
  return setNodeAnimations(doc, nodeId, animations.map((play, i) => {
    if (i !== index) return play;
    const next: NodeAnimation = { ...play, [key]: value };
    if (value === undefined) delete next[key];
    return next;
  }));
}

/** Sets the ms this play waits beyond its timeline's delay, for sequences; `undefined` removes it. */
export function setPlayDelay(doc: SiteDocument, nodeId: string, index: number, ms: number | undefined): SiteDocument {
  return setPlayField(doc, nodeId, index, 'delay', ms);
}

/** Plays the animation on each child of the node in turn; `undefined` plays it on the node again. */
export function setStagger(doc: SiteDocument, nodeId: string, index: number, stagger: Stagger | undefined): SiteDocument {
  return setPlayField(doc, nodeId, index, 'stagger', stagger);
}

/** Lets another node's hover, focus, click or scrolling into view start this play; `undefined` means the node itself. */
export function setTriggerSource(doc: SiteDocument, nodeId: string, index: number, sourceId: string | undefined): SiteDocument {
  return setPlayField(doc, nodeId, index, 'triggerNodeId', sourceId);
}

/** Sets how a `scroll` play follows scrolling. */
export function setScrollLink(doc: SiteDocument, nodeId: string, index: number, link: ScrollLink | undefined): SiteDocument {
  return setPlayField(doc, nodeId, index, 'scroll', link);
}

/**
 * `play` started by `trigger` instead, without the fields the schema forbids with it: a scroll play has no iterations,
 * delay, source or stagger, and gets a link to the node crossing the viewport; any other play has no scroll link, and a
 * load play has no source.
 */
export function withTrigger(play: NodeAnimation, trigger: AnimationTrigger): NodeAnimation {
  const { iterations, delay, triggerNodeId, stagger, scroll, ...rest } = play;
  if (trigger === 'scroll') return { ...rest, trigger, scroll: scroll ?? { source: 'view' } };
  return {
    ...rest,
    trigger,
    ...(iterations === undefined ? {} : { iterations }),
    ...(delay === undefined ? {} : { delay }),
    ...(triggerNodeId === undefined || trigger === 'load' ? {} : { triggerNodeId }),
    ...(stagger === undefined ? {} : { stagger }),
  };
}

// =============================================================================
// Sources and references
// =============================================================================

const ownNode = (doc: SiteDocument, id: string): Node | undefined => (Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined);

const isLinkBlock = (node: Node): boolean => node.type === 'interactive' && node.properties?.kind === 'link';

/** Whether a node or page above `node` is a link block, so a button there is not a `<button>`. */
function insideLinkBlock(doc: SiteDocument, node: Node): boolean {
  const seen = new Set<string>();
  for (let id = node.parentId; typeof id === 'string' && !seen.has(id); ) {
    seen.add(id);
    const parent = ownNode(doc, id);
    if (!parent) return false;
    if (isLinkBlock(parent)) return true;
    id = parent.parentId;
  }
  return false;
}

/** Whether `node` renders as a `<button>`: a button without a link, not inside a link block. Only those can start a click play. */
export function isClickSource(doc: SiteDocument, node: Node): boolean {
  const href = node.properties?.href;
  return node.type === 'button' && (href === undefined || href === '') && !insideLinkBlock(doc, node);
}

/** The buttons on a page that can start a click play, in tree order. */
export function clickSources(doc: SiteDocument, pageId: string): Node[] {
  const found: Node[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string): void => {
    for (const child of getChildren(doc, parentId)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (isClickSource(doc, child)) found.push(child);
      walk(child.id);
    }
  };
  walk(pageId);
  return found;
}

/** Types whose children a stagger can play over: not a leaf, and not a component instance, which shows another node's. */
const STAGGER_TYPES = new Set(['root', 'frame', 'section', 'container', 'interactive']);

/** Why one play cannot do what it says, as `[field, message]`, or null. Only the first problem is reported. */
function playProblem(doc: SiteDocument, node: Node, play: NodeAnimation): [string, string] | null {
  if (!hasTimeline(doc, play.timelineId)) return ['timelineId', `timeline "${play.timelineId}" does not exist`];
  const source = play.triggerNodeId === undefined ? node : ownNode(doc, play.triggerNodeId);
  if (!source) return ['triggerNodeId', `node "${play.triggerNodeId}" does not exist`];
  if (play.trigger === 'click' && !isClickSource(doc, source)) return [play.triggerNodeId === undefined ? 'trigger' : 'triggerNodeId', 'a click needs a button without a link'];
  if (play.stagger && (!STAGGER_TYPES.has(node.type) || getChildren(doc, node.id).length === 0)) return ['stagger', 'a stagger needs an element with children'];
  return null;
}

/**
 * Every node animation that cannot play as written, in node id order: it names a timeline or a source node the
 * document does not have, a click is not started by a button without a link, or a stagger is on an element without
 * children. These do not make the document invalid (the renderer skips them with a warning); they are for an editor
 * to point out.
 */
export function getAnimationReferenceIssues(doc: SiteDocument): AnimationReferenceIssue[] {
  const issues: AnimationReferenceIssue[] = [];
  for (const key of Object.keys(doc.nodes).sort()) {
    const node = doc.nodes[key]!;
    (node.animations ?? []).forEach((play, index) => {
      const problem = playProblem(doc, node, play);
      if (problem) issues.push({ path: pointer('nodes', key, 'animations', String(index), problem[0]), message: problem[1], nodeId: key });
    });
  }
  return issues;
}

/**
 * The nodes with `removed` ids taken out, and every remaining play started by one of them started by its own node
 * again, so none is left naming a node that is gone (as `removeTimeline` does for timelines).
 */
export function withoutNodes(nodes: SiteDocument['nodes'], removed: ReadonlySet<string>): SiteDocument['nodes'] {
  const kept: SiteDocument['nodes'] = {};
  for (const [key, node] of Object.entries(nodes)) {
    if (removed.has(key)) continue;
    const plays = node.animations;
    const orphaned = plays?.some((play) => play.triggerNodeId !== undefined && removed.has(play.triggerNodeId));
    kept[key] = orphaned
      ? withNodeAnimations(node, plays!.map(({ triggerNodeId, ...play }) => (triggerNodeId !== undefined && removed.has(triggerNodeId) ? play : { ...play, triggerNodeId })))
      : node;
  }
  return kept;
}
