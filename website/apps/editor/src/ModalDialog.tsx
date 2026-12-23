/**
 * The frame of the account dialogs, the image picker and the earlier versions dialog: a native `<dialog>` opened with
 * showModal, so the rest of the editor is inert while it is open. Tab and Shift+Tab wrap round its controls, Escape
 * (the dialog's cancel event) asks the caller to close it, and focus goes back to what opened it (or where
 * `returnFocus` says). Mounting it opens it; the caller closes it by unmounting it, through `onClose`.
 */

import { createUniqueId, onCleanup, onMount, type JSX } from 'solid-js';
import { focusableIn, wrapTab } from './dialog-focus';
import './modal-dialog.css';

export function ModalDialog(props: {
  title: string;
  onClose(): void;
  children: JSX.Element;
  /** An extra class for the dialog's size. */
  class?: string;
  /** Where focus goes when it closes, when not back to what opened it (read as it closes). */
  returnFocus?: () => HTMLElement | undefined;
}): JSX.Element {
  let dialog!: HTMLDialogElement;
  const titleId = createUniqueId();
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  /** Set as it unmounts, when the close it makes is the caller's own. */
  let unmounting = false;

  onMount(() => {
    dialog.showModal();
    // The first control after Close, when there is one: what the dialog is for, rather than closing it.
    const controls = focusableIn(dialog);
    (controls[1] ?? controls[0])?.focus();
  });
  onCleanup(() => {
    unmounting = true;
    if (dialog.open) dialog.close();
    // Closing puts focus back where it was, unless the opener went meanwhile (a menu that closed).
    const target = props.returnFocus?.() ?? opener;
    queueMicrotask(() => { if (target?.isConnected) target.focus(); });
  });

  return (
    <dialog
      ref={dialog}
      class={`modal account-modal ${props.class ?? ''}`}
      aria-labelledby={titleId}
      onKeyDown={(event) => wrapTab(dialog, event)}
      // Escape: the caller closes it, so its state and the dialog agree.
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      // A close the browser made on its own (a second Escape it would not let be cancelled). A caller that stays
      // mounted (to ask before throwing changes away) has it shown again.
      onClose={() => {
        if (unmounting) return;
        props.onClose();
        if (!unmounting && !dialog.open) dialog.showModal();
      }}
    >
      <div class="modal-heading">
        <h2 id={titleId}>{props.title}</h2>
        <button class="icon-button" aria-label="Close" onClick={() => props.onClose()}>×</button>
      </div>
      <div class="account-modal-body">{props.children}</div>
    </dialog>
  );
}
