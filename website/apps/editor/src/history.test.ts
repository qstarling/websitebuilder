import type { SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it, vi } from 'vitest';
import { GROUP_WINDOW_MS, createDocumentHistory, emptyHistory, record, redo, undo, validateEdit } from './history';
import { makeStarterDocument } from './starter-documents';

describe('undo history', () => {
  it('undoes and redoes in order', () => {
    let history = emptyHistory<string>();
    history = record(history, 'a', { now: 0 });
    history = record(history, 'b', { now: 5000 });
    // Current value is "c".
    const back = undo(history, 'c')!;
    expect(back.value).toBe('b');
    const backAgain = undo(back.history, back.value)!;
    expect(backAgain.value).toBe('a');
    expect(undo(backAgain.history, backAgain.value)).toBeNull();
    const forward = redo(backAgain.history, backAgain.value)!;
    expect(forward.value).toBe('b');
    expect(redo(forward.history, forward.value)!.value).toBe('c');
  });

  it('a new edit clears redo', () => {
    let history = record(emptyHistory<string>(), 'a', { now: 0 });
    const back = undo(history, 'b')!;
    history = record(back.history, back.value, { now: 10 });
    expect(history.future).toEqual([]);
    expect(redo(history, 'c')).toBeNull();
  });

  it('keystrokes in one field within the window are one step', () => {
    let history = emptyHistory<string>();
    history = record(history, '', { group: 'title', now: 0 });
    history = record(history, 'H', { group: 'title', now: 200 });
    history = record(history, 'He', { group: 'title', now: 400 });
    expect(history.past).toEqual(['']);
    // A pause starts a new step, and so does another field.
    history = record(history, 'Hel', { group: 'title', now: 400 + GROUP_WINDOW_MS });
    history = record(history, 'Hell', { group: 'route', now: 400 + GROUP_WINDOW_MS + 1 });
    expect(history.past).toEqual(['', 'Hel', 'Hell']);
  });

  it('an undo ends the group, so the next keystroke is a step of its own', () => {
    let history = record(emptyHistory<string>(), '', { group: 'title', now: 0 });
    history = record(history, 'a', { group: 'title', now: 10 });
    const back = undo(history, 'ab')!;
    history = record(back.history, back.value, { group: 'title', now: 20 });
    expect(history.past).toEqual(['']);
  });

  it('keeps at most `limit` steps', () => {
    let history = emptyHistory<number>();
    for (let i = 0; i < 10; i++) history = record(history, i, { now: i * 10_000, limit: 3 });
    expect(history.past).toEqual([7, 8, 9]);
  });
});

/** The starter document with the heading's text set to `text`. */
function withHeading(doc: SiteDocument, text: string): SiteDocument {
  const node = doc.nodes.name!;
  return { ...doc, nodes: { ...doc.nodes, name: { ...node, properties: { ...node.properties, text } } } };
}

/** The starter document with a heading whose id does not match its key, which validation refuses. */
function withBadId(doc: SiteDocument): SiteDocument {
  return { ...doc, nodes: { ...doc.nodes, name: { ...doc.nodes.name!, id: 'other' } } };
}

describe('validateEdit', () => {
  const doc = makeStarterDocument();

  it('accepts a valid edit, checking the whole document without a check', () => {
    const result = validateEdit(withHeading(doc, 'Hi'));
    expect(result.ok).toBe(true);
  });

  it('checks only the node a node check names', () => {
    const result = validateEdit(withBadId(doc), { node: 'name' });
    expect(result).toMatchObject({ ok: false, issues: [{ path: '/id' }] });
    // The same broken heading passes when the edit says it changed another node.
    expect(validateEdit(withBadId(doc), { node: 'intro' }).ok).toBe(true);
  });

  it('puts token issues under /tokens', () => {
    const next = { ...doc, tokens: { ...doc.tokens, colors: { ...doc.tokens.colors, primary: 7 } } } as unknown as SiteDocument;
    const result = validateEdit(next, { tokens: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]!.path.startsWith('/tokens/colors')).toBe(true);
  });

  it('refuses an edit to a post that no longer exists', () => {
    expect(validateEdit(doc, { content: { kind: 'posts', id: 'gone' } })).toEqual({
      ok: false,
      issues: [{ path: '', message: 'that item no longer exists' }],
    });
  });

  it('accepts a listing check when there is no listing', () => {
    expect(validateEdit(doc, { listing: 'posts' }).ok).toBe(true);
  });

  it('always gives a reason for a rejected document', () => {
    const result = validateEdit({ ...doc, pages: 'nope' } as unknown as SiteDocument);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });
});

describe('createDocumentHistory', () => {
  function setup() {
    const deps = { initial: makeStarterDocument(), setStatus: vi.fn(), changed: vi.fn(), busy: vi.fn(() => false), shown: vi.fn() };
    return { deps, doc: createDocumentHistory(deps) };
  }

  it('applies a valid edit, records it for undo and schedules a save', () => {
    const { deps, doc } = setup();
    expect(doc.commit(withHeading(doc.document(), 'Hi'), { check: { node: 'name' } })).toBe(true);
    expect(doc.document().nodes.name!.properties!.text).toBe('Hi');
    expect(doc.history().past).toHaveLength(1);
    expect(deps.setStatus).toHaveBeenLastCalledWith('Saving…');
    expect(deps.changed).toHaveBeenCalledTimes(1);
  });

  it('leaves the document and history alone when an edit is rejected, and says why', () => {
    const { deps, doc } = setup();
    const before = doc.document();
    const issues = doc.tryCommit(withBadId(before), { check: { node: 'name' } });
    expect(issues).toHaveLength(1);
    expect(doc.document()).toBe(before);
    expect(doc.history().past).toEqual([]);
    expect(deps.setStatus).toHaveBeenLastCalledWith('Change not saved: id id "other" does not match its key "name".');
    expect(deps.changed).not.toHaveBeenCalled();
  });

  it('undoes keystrokes in one field as one step, and redoes them', () => {
    const { deps, doc } = setup();
    const original = doc.document();
    for (const text of ['H', 'Hi', 'Hi!']) doc.commit(withHeading(doc.document(), text), { group: 'name.text', check: { node: 'name' } });
    expect(doc.history().past).toEqual([original]);
    doc.undo();
    expect(doc.document()).toBe(original);
    expect(deps.shown).toHaveBeenLastCalledWith(original);
    doc.redo();
    expect(doc.document().nodes.name!.properties!.text).toBe('Hi!');
    expect(deps.changed).toHaveBeenCalledTimes(5);
  });

  it('waits with undo while busy (a drag in progress)', () => {
    const { deps, doc } = setup();
    doc.commit(withHeading(doc.document(), 'Hi'));
    deps.busy.mockReturnValue(true);
    doc.undo();
    expect(doc.document().nodes.name!.properties!.text).toBe('Hi');
  });

  it('keeps the replaced version one undo away, and starts over on reset', () => {
    const { doc } = setup();
    const original = doc.document();
    doc.replace(withHeading(original, 'From another tab'));
    doc.undo();
    expect(doc.document()).toBe(original);
    doc.reset(withHeading(original, 'Other project'));
    expect(doc.history()).toEqual(emptyHistory());
  });
});
