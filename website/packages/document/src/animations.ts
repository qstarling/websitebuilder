/**
 * @fileoverview Timelines (the document's `animations`) and the nodes that play them (`Node.animations`).
 *
 * Every helper is pure and returns a new document; none of them validate. A node that names a timeline the
 * document does not have is not invalid, the way a model naming a missing scene is not: the renderer skips the
 * animation with a warning, and `getAnimationReferenceIssues` lists such references for an editor to show.
 */

import type { AnimationType, Node, NodeAnimation, SiteDocument, Timeline } from '@portfolio-blog/schema-ts';
import { createUniqueId } from './ids.js';
import { pointer } from './pointer.js';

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

/**
 * Every node animation that names a timeline the document does not have, in node id order. These do not make the
 * document invalid (the renderer skips them with a `missing-timeline` warning); they are for an editor to point out.
 */
export function getAnimationReferenceIssues(doc: SiteDocument): AnimationReferenceIssue[] {
  const issues: AnimationReferenceIssue[] = [];
  for (const key of Object.keys(doc.nodes).sort()) {
    (doc.nodes[key]!.animations ?? []).forEach((animation, index) => {
      if (hasTimeline(doc, animation.timelineId)) return;
      issues.push({
        path: pointer('nodes', key, 'animations', String(index), 'timelineId'),
        message: `timeline "${animation.timelineId}" does not exist`,
        nodeId: key,
      });
    });
  }
  return issues;
}
