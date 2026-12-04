import { describe, expect, it, vi } from 'vitest';
import { createShortcutHandler, type ShortcutActions } from './keyboard';

function setup(state: { dialog?: boolean; selection?: boolean; component?: boolean } = {}) {
  const actions = {
    closeDialog: vi.fn(() => state.dialog === true),
    dialogOpen: vi.fn(() => state.dialog === true),
    hasSelection: vi.fn(() => state.selection === true),
    clearSelection: vi.fn(),
    stopEditingComponent: vi.fn(() => state.component === true),
    deleteSelected: vi.fn(),
    duplicateSelected: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
  } satisfies ShortcutActions;
  return { actions, onKey: createShortcutHandler(actions) };
}

/** A key press on an element, which is inside a text field when `inField` is set. */
function press(key: string, options: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean; inField?: boolean } = {}) {
  const target = { nodeType: 1, closest: () => (options.inField ? {} : null) };
  return {
    key,
    ctrlKey: options.ctrl ?? false,
    metaKey: options.meta ?? false,
    shiftKey: options.shift ?? false,
    altKey: options.alt ?? false,
    target,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> };
}

describe('keyboard shortcuts', () => {
  it('undoes with Ctrl or Cmd+Z, and redoes with Shift or Ctrl+Y', () => {
    const { actions, onKey } = setup();
    onKey(press('z', { ctrl: true }));
    onKey(press('z', { meta: true }));
    onKey(press('Z', { ctrl: true, shift: true }));
    onKey(press('y', { ctrl: true }));
    expect(actions.undo).toHaveBeenCalledTimes(2);
    expect(actions.redo).toHaveBeenCalledTimes(2);
  });

  it('leaves Ctrl+Alt combinations and plain letters alone', () => {
    const { actions, onKey } = setup({ selection: true });
    const event = press('z', { ctrl: true, alt: true });
    onKey(event);
    onKey(press('d'));
    expect(actions.undo).not.toHaveBeenCalled();
    expect(actions.duplicateSelected).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('deletes and duplicates only with a selection', () => {
    const none = setup();
    const del = press('Delete');
    none.onKey(del);
    none.onKey(press('d', { ctrl: true }));
    expect(none.actions.deleteSelected).not.toHaveBeenCalled();
    expect(del.preventDefault).not.toHaveBeenCalled();

    const some = setup({ selection: true });
    some.onKey(press('Backspace'));
    some.onKey(press('d', { meta: true }));
    expect(some.actions.deleteSelected).toHaveBeenCalledTimes(1);
    expect(some.actions.duplicateSelected).toHaveBeenCalledTimes(1);
  });

  it('keeps the browser’s own keys inside a text field', () => {
    const { actions, onKey } = setup({ selection: true });
    onKey(press('z', { ctrl: true, inField: true }));
    onKey(press('Backspace', { inField: true }));
    expect(actions.undo).not.toHaveBeenCalled();
    expect(actions.deleteSelected).not.toHaveBeenCalled();
  });

  it('ignores canvas shortcuts while a dialog is open', () => {
    const { actions, onKey } = setup({ dialog: true, selection: true });
    onKey(press('Delete'));
    onKey(press('z', { ctrl: true }));
    expect(actions.deleteSelected).not.toHaveBeenCalled();
    expect(actions.undo).not.toHaveBeenCalled();
  });

  it('steps out with Escape: a dialog first, then the selection, then the component', () => {
    const dialog = setup({ dialog: true, selection: true });
    dialog.onKey(press('Escape'));
    expect(dialog.actions.clearSelection).not.toHaveBeenCalled();

    // A dialog of a panel's own (the 3D view) closes itself; the selection behind it stays.
    const own = setup({ selection: true });
    own.actions.dialogOpen.mockReturnValue(true);
    const ownEscape = press('Escape');
    own.onKey(ownEscape);
    expect(own.actions.clearSelection).not.toHaveBeenCalled();
    expect(ownEscape.preventDefault).not.toHaveBeenCalled();

    const selection = setup({ selection: true, component: true });
    selection.onKey(press('Escape'));
    expect(selection.actions.clearSelection).toHaveBeenCalled();
    expect(selection.actions.stopEditingComponent).not.toHaveBeenCalled();

    const component = setup({ component: true });
    const event = press('Escape');
    component.onKey(event);
    expect(component.actions.stopEditingComponent).toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalled();

    // With nothing to step out of, Escape is left to the browser, even inside a text field.
    const nothing = press('Escape', { inField: true });
    setup().onKey(nothing);
    expect(nothing.preventDefault).not.toHaveBeenCalled();
  });

  it('gives the vector editor the first say, outside text fields and dialogs', () => {
    const vectorKey = vi.fn((event: KeyboardEvent) => event.key === 'Escape' || event.key === 'Delete');
    const actions = { ...setup({ selection: true }).actions, vectorKey };
    const onKey = createShortcutHandler(actions);

    // Escape leaves the vector's edit mode first: the element stays selected.
    const escape = press('Escape');
    onKey(escape);
    expect(actions.clearSelection).not.toHaveBeenCalled();
    expect(escape.preventDefault).toHaveBeenCalled();
    onKey(press('Delete'));
    expect(actions.deleteSelected).not.toHaveBeenCalled();

    // A key it does not use goes on to the editor's own shortcuts.
    onKey(press('z', { ctrl: true }));
    expect(actions.undo).toHaveBeenCalledTimes(1);

    // Typing in a field, or with a dialog open, never reaches it.
    vectorKey.mockClear();
    onKey(press('Delete', { inField: true }));
    createShortcutHandler({ ...setup({ dialog: true }).actions, vectorKey })(press('Escape'));
    expect(vectorKey).not.toHaveBeenCalled();
  });
});
