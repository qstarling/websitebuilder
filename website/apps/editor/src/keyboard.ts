/**
 * The editor's keyboard shortcuts. One handler serves both the editor's window and the canvas
 * frame's document, since after a press on the canvas the focus is in the frame.
 */

import { isElement } from './PreviewFrame';

export interface ShortcutActions {
  /** Closes the open dialog, if there is one, and says whether it did. */
  closeDialog(): boolean;
  dialogOpen(): boolean;
  hasSelection(): boolean;
  clearSelection(): void;
  /** Leaves the component being edited, if there is one, and says whether it did. */
  stopEditingComponent(): boolean;
  deleteSelected(): void;
  duplicateSelected(): void;
  undo(): void;
  redo(): void;
}

/**
 * Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z (or Ctrl+Y) undo and redo, Ctrl/Cmd+D duplicates, Delete
 * removes the selected element, and Escape closes a dialog or steps out of the selection.
 * Inside a text field the browser's own keys apply.
 */
export function createShortcutHandler(actions: ShortcutActions): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.key === 'Escape') {
      if (actions.closeDialog()) event.preventDefault();
      else if (actions.hasSelection()) {
        actions.clearSelection();
        event.preventDefault();
      } else if (actions.stopEditingComponent()) event.preventDefault();
      return;
    }
    const target = isElement(event.target) ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable]')) return;
    // Shortcuts act on the canvas, not on whatever a dialog is showing.
    if (actions.dialogOpen()) return;
    if ((event.key === 'Delete' || event.key === 'Backspace') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (!actions.hasSelection()) return;
      event.preventDefault();
      actions.deleteSelected();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'z') {
      event.preventDefault();
      if (event.shiftKey) actions.redo();
      else actions.undo();
    } else if (key === 'y') {
      event.preventDefault();
      actions.redo();
    } else if (key === 'd' && actions.hasSelection()) {
      event.preventDefault();
      actions.duplicateSelected();
    }
  };
}
