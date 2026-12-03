/**
 * Notices: short messages at the bottom of the editor that do not block it. An edit that removes something
 * (a page, a timeline...) says so with an Undo button instead of asking first, and an error nothing else caught
 * says so without stopping the editor.
 */

import { For, Show, createSignal, onCleanup, type JSX } from 'solid-js';

export interface NoticeAction {
  label: string;
  run(): void;
}

export interface Notice {
  id: number;
  message: string;
  tone: 'info' | 'error';
  action?: NoticeAction;
}

/** How long a notice with an Undo stays: long enough to read and reach the button. */
export const UNDO_NOTICE_MS = 10_000;
/** At most this many notices show at once; a new one pushes the oldest out. */
const MAX_NOTICES = 3;

export type Notices = ReturnType<typeof createNotices>;

export function createNotices() {
  const [list, setList] = createSignal<readonly Notice[]>([]);
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextId = 1;

  function dismiss(id: number) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    setList((notices) => notices.filter((notice) => notice.id !== id));
  }

  /** Shows a notice, for `ms` or until dismissed; returns its id. The same message twice shows once. */
  function show(notice: Omit<Notice, 'id'>, ms?: number): number {
    const same = list().find((shown) => shown.message === notice.message && shown.tone === notice.tone);
    if (same) dismiss(same.id);
    const id = nextId++;
    setList((notices) => [...notices, { ...notice, id }].slice(-MAX_NOTICES));
    if (ms !== undefined) timers.set(id, setTimeout(() => dismiss(id), ms));
    return id;
  }

  onCleanup(() => timers.forEach((timer) => clearTimeout(timer)));
  return { list, show, dismiss };
}

/** The notices, in a polite live region so a screen reader reads each new one. */
export function NoticeArea(props: { notices: Notices }): JSX.Element {
  return (
    <div class="notices" role="status" aria-live="polite">
      <For each={props.notices.list()}>
        {(notice) => (
          <div class="notice" classList={{ error: notice.tone === 'error' }}>
            <span>{notice.message}</span>
            <Show when={notice.action}>
              {(action) => (
                <button
                  class="button small"
                  // The notice in the name, so "Undo" here is told apart from the top bar's Undo.
                  aria-label={`${action().label}: ${notice.message}`}
                  onClick={() => { props.notices.dismiss(notice.id); action().run(); }}
                >{action().label}</button>
              )}
            </Show>
            <button class="icon-button notice-close" aria-label="Dismiss" onClick={() => props.notices.dismiss(notice.id)}>×</button>
          </div>
        )}
      </For>
    </div>
  );
}
