/**
 * The animation playing on the page canvas, if any. The canvas holds the page's own animations still (so the
 * element boxes it measures, drags and outlines are where the layout puts them) and plays one only when the
 * Animation panel asks: a Play button, or an edit to the timeline. The canvas adds `animationPreviewCss()` to its
 * frame. It is a CSS signal and nothing else, with no renderer code, so the canvas does not pull the animation code
 * into the editor's first chunk: what to play is worked out by `animation-playback.ts`, loaded with the panel.
 */

import { createSignal } from 'solid-js';

const [css, setCss] = createSignal('');
let timer: ReturnType<typeof setTimeout> | undefined;

/** The rules that play the previewed animation in the canvas frame, or `''` when none is playing. */
export const animationPreviewCss = css;

/** Stops the preview, leaving the element as the page shows it. */
export function stopAnimation(): void {
  clearTimeout(timer);
  timer = undefined;
  setCss('');
}

/** Shows `next` on the canvas in place of any preview, and stops it after `ms` when given. */
export function setPreviewCss(next: string, ms?: number): void {
  stopAnimation();
  setCss(next);
  if (ms !== undefined) timer = setTimeout(stopAnimation, ms);
}
