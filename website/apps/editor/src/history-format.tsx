/**
 * What the account's history (HistoryPanel.tsx) and a local project's earlier versions (LocalHistoryDialog.tsx) show
 * alike: when a version is from, its row, and the same two verbs, Restore and Open as a copy.
 */

import { Show, type JSX } from 'solid-js';

/** When a version is from, as both dialogs write it: "15 Dec 2026, 14:05". */
export const when = (at: string | number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The name a version opened as a copy gets: the project's, with when the version is from. */
export const copyName = (name: string, at: string | number) => `${name} (${when(at)})`;

/** One version in a history list: what it is and when, then (as children) what can be done with it. */
export function HistoryRow(props: { label: string; at: string | number; details?: string; current?: boolean; children: JSX.Element }): JSX.Element {
  return (
    <li class="account-row" classList={{ current: props.current === true }}>
      <span>
        <strong>{props.label}</strong>
        <small> · {when(props.at)}{props.details ?? ''}</small>
      </span>
      {props.children}
    </li>
  );
}

/**
 * Restore (left out for the version open now) and Open as a copy, each naming the version, so a screen reader tells
 * the rows' buttons apart; `children` follow them.
 */
export function HistoryButtons(props: {
  at: string | number;
  busy: boolean;
  restore?: () => void;
  openCopy(): void;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <span class="account-row-buttons">
      <Show when={props.restore}>
        {(restore) => <button class="button small" aria-label={`Restore the version from ${when(props.at)}`} disabled={props.busy} onClick={() => restore()()}>Restore</button>}
      </Show>
      <button class="button small ghost" aria-label={`Open as a copy: the version from ${when(props.at)}`} disabled={props.busy} onClick={() => props.openCopy()}>Open as a copy</button>
      {props.children}
    </span>
  );
}
