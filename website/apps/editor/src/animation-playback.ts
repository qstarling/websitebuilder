/**
 * Playing one timeline on one element of the canvas, for the Animation panel. It is apart from
 * `animation-preview.ts`, which the canvas imports, because it needs the renderer's animation code: only the panel,
 * which is loaded when first needed, imports it.
 */

import type { SiteDocument } from '@portfolio-blog/document';
import { previewAnimationCss } from '@portfolio-blog/renderer';
import { playLength } from './animation-editing';
import { setPreviewCss, stopAnimation } from './animation-preview';

/** How long Play shows a scroll-linked play, which has no length of its own, in ms. */
export const SCROLL_PREVIEW_MS = 1000;

let plays = 0;

/**
 * Plays timeline `timelineId` once on node `nodeId` in the canvas, from the start even if it is playing already,
 * and stops it when it is over. A `scroll` play runs for {@link SCROLL_PREVIEW_MS}. Returns false (and plays nothing)
 * when the timeline has nothing to animate.
 */
export function playAnimation(doc: SiteDocument, nodeId: string, timelineId: string, scroll = false): boolean {
  plays += 1;
  const duration = scroll ? SCROLL_PREVIEW_MS : undefined;
  const next = previewAnimationCss(doc, nodeId, timelineId, plays, duration);
  if (next === null) {
    stopAnimation();
    return false;
  }
  const timeline = doc.animations[timelineId]!;
  // The keyframes hold the last frame (`both`), so the preview ends by putting the element back.
  setPreviewCss(next, playLength(scroll ? { ...timeline, duration } : timeline) + 100);
  return true;
}

/** Whether the editor's user asked for reduced motion: then edits do not replay, though Play still plays. */
const prefersReducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** {@link playAnimation} after an edit, unless the editor's user prefers reduced motion. */
export function replayAnimation(...args: Parameters<typeof playAnimation>): boolean {
  return !prefersReducedMotion() && playAnimation(...args);
}
