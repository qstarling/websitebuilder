/**
 * The message beside a field whose last edit was refused. One field at a time has one: an error
 * belongs to the field it was shown beside, and moving elsewhere clears it.
 */

import { Show, createSignal, type JSX } from 'solid-js';

/** Shown beside a number field holding text that is not a number. */
export const NOT_A_NUMBER_MESSAGE = 'Not saved: enter a number.';
export const REVERTED_MESSAGE = 'That value was not valid, so the field is back to its last saved value.';

export interface FieldErrorState {
  /** The field whose last edit was rejected, and what to tell the user about it. */
  current(): { field: string; message: string } | null;
  set(error: { field: string; message: string } | null): void;
  isInvalid(field: string): boolean;
  /** When a field is left holding a rejected value, puts back what is saved and says so. */
  revertIfInvalid(field: string, input: HTMLInputElement | HTMLTextAreaElement, saved: string): void;
  /** The message for `field` (or, with `prefix`, any field starting with it), when there is one. */
  FieldError(props: { field: string; prefix?: boolean }): JSX.Element;
}

export function createFieldErrors(): FieldErrorState {
  const [current, set] = createSignal<{ field: string; message: string } | null>(null);

  function revertIfInvalid(field: string, input: HTMLInputElement | HTMLTextAreaElement, saved: string) {
    if (current()?.field !== field) return;
    input.value = saved;
    set({ field, message: REVERTED_MESSAGE });
  }

  function FieldError(props: { field: string; prefix?: boolean }) {
    const error = () => {
      const shown = current();
      if (!shown) return null;
      return (props.prefix ? shown.field.startsWith(props.field) : shown.field === props.field) ? shown.message : null;
    };
    return <Show when={error()}>{(message) => <small class="field-error" role="alert">{message()}</small>}</Show>;
  }

  return { current, set, isInvalid: (field) => current()?.field === field, revertIfInvalid, FieldError };
}
