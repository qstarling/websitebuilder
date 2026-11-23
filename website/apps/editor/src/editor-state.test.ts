import { createEmptyDocument, type Node, type SiteDocument } from '@portfolio-blog/document';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_WINDOW_MS,
  debounce,
  describeIssues,
  editablePropertyKeys,
  emptyHistory,
  hasContent,
  idInUse,
  layerOrder,
  parsePropertyInput,
  record,
  redo,
  undo,
} from './editor-state';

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

  it('keeps at most `limit` steps', () => {
    let history = emptyHistory<number>();
    for (let i = 0; i < 10; i++) history = record(history, i, { now: i * 10_000, limit: 3 });
    expect(history.past).toEqual([7, 8, 9]);
  });
});

describe('idInUse', () => {
  it('checks both pages and nodes, and only own keys', () => {
    const doc = createEmptyDocument();
    doc.pages.home = { id: 'home', route: '/', title: 'Home' };
    doc.nodes.hero = { id: 'hero', type: 'section', parentId: 'home', order: 0 };
    expect(idInUse(doc, 'home')).toBe(true);
    expect(idInUse(doc, 'hero')).toBe(true);
    expect(idInUse(doc, 'other')).toBe(false);
    expect(idInUse(doc, 'constructor')).toBe(false);
  });
});

describe('describeIssues', () => {
  it('names the property and the problem', () => {
    expect(describeIssues([{ path: '/properties/level', message: 'must be <= 6' }])).toBe('level must be <= 6.');
    expect(describeIssues([{ path: '/nodes/name/properties/text', message: 'must be string' }])).toBe('text must be string.');
  });

  it('keeps other paths readable and counts the rest', () => {
    expect(describeIssues([
      { path: '/pages/home/route', message: 'must match pattern "^/"' },
      { path: '/layout/0/width', message: 'must be >= 0' },
    ])).toBe('pages › home › route must match pattern "^/". (1 more problem)');
    expect(describeIssues([{ path: '/a~1b', message: 'is wrong.' }])).toBe('a/b is wrong.');
    expect(describeIssues([{ path: '', message: 'must be an object' }])).toBe('must be an object.');
    expect(describeIssues([])).toBe('the change is not valid.');
  });
});

describe('editable properties', () => {
  it('lists only strings and finite numbers', () => {
    expect(editablePropertyKeys({
      text: 'Hi',
      level: 2,
      shapes: [{ kind: 'rect' }],
      options: { a: 1 },
      visible: true,
      empty: null,
      bad: Number.NaN,
    })).toEqual(['text', 'level']);
    expect(editablePropertyKeys(undefined)).toEqual([]);
  });

  it('keeps numbers numeric and rejects text that is not a number', () => {
    expect(parsePropertyInput(1, '3')).toEqual({ ok: true, value: 3 });
    expect(parsePropertyInput(1, 'abc')).toEqual({ ok: false });
    expect(parsePropertyInput(1, ' ')).toEqual({ ok: false });
    expect(parsePropertyInput('Hello', '42')).toEqual({ ok: true, value: '42' });
  });
});

function docWith(nodes: Node[], pages: string[] = ['home']): SiteDocument {
  const doc = createEmptyDocument();
  for (const id of pages) doc.pages[id] = { id, route: id === 'home' ? '/' : `/${id}`, title: id };
  for (const node of nodes) doc.nodes[node.id] = node;
  return doc;
}

describe('layerOrder', () => {
  it('lists parents before children, siblings by order, and only this page', () => {
    const doc = docWith([
      { id: 'b', type: 'section', parentId: 'home', order: 1 },
      { id: 'a', type: 'section', parentId: 'home', order: 0 },
      { id: 'a2', type: 'text', parentId: 'a', order: 1 },
      { id: 'a1', type: 'text', parentId: 'a', order: 0 },
      { id: 'b1', type: 'text', parentId: 'b', order: 0 },
      { id: 'other', type: 'text', parentId: 'about', order: 0 },
    ], ['home', 'about']);
    expect(layerOrder(doc, 'home').map((n) => n.id)).toEqual(['a', 'a1', 'a2', 'b', 'b1']);
    expect(layerOrder(doc, 'about').map((n) => n.id)).toEqual(['other']);
  });

  it('leaves out nodes caught in a parent cycle', () => {
    const doc = docWith([
      { id: 'a', type: 'section', parentId: 'home', order: 0 },
      { id: 'b', type: 'section', parentId: 'a', order: 0 },
    ]);
    // A hand-edited document could point a node back up its own chain.
    doc.nodes.c = { id: 'c', type: 'section', parentId: 'b', order: 0 };
    doc.nodes.a = { ...doc.nodes.a!, parentId: 'c' };
    expect(layerOrder(doc, 'home')).toEqual([]);
  });
});

describe('hasContent', () => {
  it('is false only for a document a user would not miss', () => {
    expect(hasContent(docWith([]))).toBe(false);
    expect(hasContent(docWith([], ['home', 'about']))).toBe(true);
    expect(hasContent(docWith([{ id: 'a', type: 'text', parentId: 'home', order: 0 }]))).toBe(true);
  });
});

describe('debounce', () => {
  afterEach(() => vi.useRealTimers());

  it('runs once after the calls stop, and flush runs it now', () => {
    vi.useFakeTimers();
    const action = vi.fn();
    const saver = debounce(action, 400);
    saver.schedule();
    vi.advanceTimersByTime(300);
    saver.schedule();
    vi.advanceTimersByTime(300);
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(action).toHaveBeenCalledTimes(1);

    saver.schedule();
    expect(saver.pending()).toBe(true);
    saver.flush();
    expect(action).toHaveBeenCalledTimes(2);
    expect(saver.pending()).toBe(false);
    saver.flush();
    expect(action).toHaveBeenCalledTimes(2);
  });
});
