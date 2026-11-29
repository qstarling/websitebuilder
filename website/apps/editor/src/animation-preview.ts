/**
 * The animation playing on the page canvas, if any. The canvas holds the page's own animations still (so the
 * element boxes it measures, drags and outlines are where the layout puts them) and plays one only when the
 * Animation panel asks: a Play button, or an edit to the timeline. The canvas adds `animationPreviewCss()` to its
 * frame. It is a module of its own, apart from the panel, so the canvas does not pull the panel in.
 */

import { createSignal } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { previewAnimationCss } from '@portfolio-blog/renderer';
import { playLength } from './animation-editing';

const [css, setCss] = createSignal('');
let plays = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** The rules that play the previewed animation in the canvas frame, or `''` when none is playing. */
export const animationPreviewCss = css;

/** Stops the preview, leaving the element as the page shows it. */
export function stopAnimation(): void {
  clearTimeout(timer);
  timer = undefined;
  setCss('');
}

/**
 * Plays timeline `timelineId` once on node `nodeId` in the canvas, from the start even if it is playing already,
 * and stops it when it is over. Returns false (and plays nothing) when the timeline has nothing to animate.
 */
export function playAnimation(doc: SiteDocument, nodeId: string, timelineId: string): boolean {
  plays += 1;
  const next = previewAnimationCss(doc, nodeId, timelineId, plays);
  stopAnimation();
  if (next === null) return false;
  setCss(next);
  // The keyframes hold the last frame (`both`), so the preview ends by putting the element back.
  timer = setTimeout(stopAnimation, playLength(doc.animations[timelineId]!) + 100);
  return true;
}
