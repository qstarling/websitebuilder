/** What the account menus and dialogs share: running a request with its busy and error state, and reading forms. */

import { Show, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import type { PlatformDialog } from './platform';

/** The open dialog when it is the object kind with `key` (`'recoveryCodes'`, say), else null. */
export function dialogOf<K extends string>(shown: PlatformDialog | null, key: K): Extract<PlatformDialog, Record<K, unknown>> | null {
  return typeof shown === 'object' && shown !== null && key in shown ? (shown as Extract<PlatformDialog, Record<K, unknown>>) : null;
}

/**
 * A form's requests: `run` runs one while `busy` says so, putting what went wrong in `error` (null when it worked),
 * as `describe` words it, and answers whether it worked.
 */
export function createRunner(describe: (cause: unknown) => string = describeError) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  async function run(task: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await task();
      return true;
    } catch (cause) {
      setError(describe(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

/** Stops `event`'s form from submitting, and returns what reads its fields, trimmed. */
export function readForm(event: SubmitEvent): (name: string) => string {
  event.preventDefault();
  const form = new FormData(event.currentTarget as HTMLFormElement);
  return (name) => String(form.get(name) ?? '').trim();
}

/** An error message for a form, read out when it appears; `id` lets a field name it in aria-describedby. */
export function FormError(props: { error: string | null; id?: string }): JSX.Element {
  return <Show when={props.error}>{(message) => <p class="import-error account-error" role="alert" id={props.id}>{message()}</p>}</Show>;
}

/**
 * A Delete button that asks for a second press ("Delete for good") while `confirming`; `verb` and `confirmVerb` word
 * other such actions ("Remove", "Yes, remove").
 */
export function DeleteButton(props: {
  name: string;
  confirming: boolean;
  disabled?: boolean;
  describedBy?: string;
  verb?: string;
  confirmVerb?: string;
  onClick(): void;
}): JSX.Element {
  const verb = () => (props.confirming ? props.confirmVerb ?? 'Delete for good' : props.verb ?? 'Delete');
  return (
    <button
      class="button small ghost danger-text"
      aria-label={props.confirming ? `${verb()}: ${props.name}` : `${verb()} ${props.name}`}
      aria-describedby={props.describedBy}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >{verb()}</button>
  );
}

/**
 * Closes a top-bar menu on a press outside it, or on Escape wherever the focus is (a button pressed in the menu
 * may have gone, leaving it on the page). Returns what removes the listeners.
 */
export function closeOnOutside(menu: () => HTMLElement | undefined, open: () => boolean, close: () => void): () => void {
  const onPointer = (event: PointerEvent) => {
    const element = menu();
    if (open() && element && !element.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open()) return;
    // Before the editor's own Escape, which would also clear the selection.
    event.stopImmediatePropagation();
    close();
    menu()?.querySelector<HTMLElement>('button[aria-expanded]')?.focus();
  };
  window.addEventListener('pointerdown', onPointer);
  window.addEventListener('keydown', onKey, true);
  return () => {
    window.removeEventListener('pointerdown', onPointer);
    window.removeEventListener('keydown', onKey, true);
  };
}
