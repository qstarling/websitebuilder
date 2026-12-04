/**
 * The account dialogs' frame: a native `<dialog>` opened with showModal, so the rest of the editor is inert while it
 * is open. Tab and Shift+Tab wrap round its controls, Escape (the dialog's cancel event) closes it, and focus goes
 * back to what opened it. Mounting it opens it; the caller closes it by unmounting it, through `onClose`.
 */

import { onCleanup, onMount, type JSX } from 'solid-js';

/**
 * Numbers the dialogs' title IDs. A counter rather than Solid's createUniqueId, which no code in the editor's first
 * chunk uses: a Solid export only these lazy modules use would be kept in that chunk, which has little room.
 */
let dialogs = 0;

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]';

export function ModalDialog(props: {
  title: string;
  onClose(): void;
  children: JSX.Element;
  /** An extra class for the dialog's size. */
  class?: string;
}): JSX.Element {
  let dialog!: HTMLDialogElement;
  const titleId = `account-dialog-${++dialogs}`;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  /** Set as it unmounts, when the close it makes is the caller's own. */
  let unmounting = false;

  const focusable = () => [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);

  onMount(() => {
    dialog.showModal();
    // The first control after Close, when there is one: what the dialog is for, rather than closing it.
    const controls = focusable();
    (controls[1] ?? controls[0])?.focus();
  });
  onCleanup(() => {
    unmounting = true;
    if (dialog.open) dialog.close();
    // Closing puts focus back where it was, unless the opener went meanwhile (a menu that closed).
    queueMicrotask(() => { if (opener?.isConnected) opener.focus(); });
  });

  /** Tab and Shift+Tab wrap round the dialog's controls, so focus never leaves it while it is open. */
  function trapTab(event: KeyboardEvent) {
    if (event.key !== 'Tab') return;
    const controls = focusable();
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <dialog
      ref={dialog}
      class={`modal account-modal ${props.class ?? ''}`}
      aria-labelledby={titleId}
      onKeyDown={trapTab}
      // Escape: the caller closes it, so its state and the dialog agree.
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      // A close the browser made on its own (a second Escape it would not let be cancelled).
      onClose={() => { if (!unmounting) props.onClose(); }}
    >
      <div class="modal-heading">
        <h2 id={titleId}>{props.title}</h2>
        <button class="icon-button" aria-label="Close" onClick={() => props.onClose()}>×</button>
      </div>
      <div class="account-modal-body">{props.children}</div>
    </dialog>
  );
}
