/**
 * Whether the Timeline dock is open, and the control that opened it. In the first chunk, so the editor's layout can
 * show the dock's slot; the dock itself (`TimelineDock.tsx`) loads the first time it opens.
 */

import { createSignal } from 'solid-js';

const [open, setOpen] = createSignal(false);
/** Counts the asks to open it, so an ask while it is open still moves focus into it. */
const [asks, setAsks] = createSignal(0);
let opener: HTMLElement | null = null;

export const timelineOpen = open;
export const timelineAsks = asks;

/** Opens the dock (or moves focus into it), remembering `from` to give focus back to when it closes. */
export function openTimeline(from: HTMLElement | null): void {
  opener = from;
  setOpen(true);
  setAsks((count) => count + 1);
}

/**
 * Closes the dock and gives focus back to the control that opened it; when that is gone (another node was selected),
 * to the Open timeline button shown now, else to the canvas.
 */
export function closeTimeline(): void {
  setOpen(false);
  const back = opener?.isConnected ? opener : document.querySelector<HTMLElement>('[data-timeline-opener]') ?? document.querySelector<HTMLElement>('.canvas-stage');
  back?.focus();
  opener = null;
}
