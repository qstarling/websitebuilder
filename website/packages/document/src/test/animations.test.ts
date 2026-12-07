import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIMELINE_DURATION,
  addTimeline,
  clickSources,
  createEmptyDocument,
  createNode,
  getAnimationReferenceIssues,
  hasTimeline,
  nodesUsingTimeline,
  removeNodeWithDescendants,
  removeTimeline,
  setNodeAnimations,
  setPlayDelay,
  setScrollLink,
  setStagger,
  setTriggerSource,
  updateTimeline,
  validateDocument,
  withTrigger,
  type NodeAnimation,
  type SiteDocument,
} from '../index';

const withNodes = (): SiteDocument => ({
  ...createEmptyDocument(),
  pages: { home: { id: 'home', route: '/', title: 'Home' } },
  nodes: {
    a: createNode('a', 'heading', 'home', 0, { text: 'A' }),
    b: createNode('b', 'text', 'home', 1, { text: 'B' }),
  },
});

describe('addTimeline', () => {
  it('adds a preset with one empty keyframe, for the renderer to fill in', () => {
    const { document, timeline } = addTimeline(withNodes(), 'slide');
    expect(timeline.id).toMatch(/^slide-[a-z0-9]{6}$/);
    expect(timeline).toEqual({
      id: timeline.id,
      type: 'slide',
      keyframes: [{ time: 0, properties: {} }],
      duration: DEFAULT_TIMELINE_DURATION,
      delay: 0,
      easing: 'ease-out',
    });
    expect(document.animations[timeline.id]).toBe(timeline);
    expect(validateDocument(document)).toBe(true);
  });

  it('starts a custom timeline with keyframes to edit', () => {
    const { timeline } = addTimeline(withNodes(), 'custom');
    expect(timeline.keyframes).toEqual([{ time: 0, properties: { opacity: 0 } }, { time: 1, properties: { opacity: 1 } }]);
  });

  it('never reuses an id', () => {
    let doc = withNodes();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const added = addTimeline(doc, 'fade');
      ids.add(added.timeline.id);
      doc = added.document;
    }
    expect(ids.size).toBe(20);
  });
});

describe('updateTimeline', () => {
  it('applies a patch, removes fields set to undefined and keeps the id', () => {
    const { document, timeline } = addTimeline(withNodes(), 'fade');
    // The type forbids a new id; a caller that passes one anyway must not rename the timeline.
    const patch = { duration: 900, delay: undefined, id: 'other' } as Parameters<typeof updateTimeline>[2];
    const next = updateTimeline(document, timeline.id, patch);
    expect(next.animations[timeline.id]).toEqual({
      id: timeline.id, type: 'fade', keyframes: timeline.keyframes, duration: 900, easing: 'ease-out',
    });
    expect(next.animations.other).toBeUndefined();
  });

  it('leaves the document alone for a missing timeline, even one named like a prototype property', () => {
    const doc = withNodes();
    expect(updateTimeline(doc, 'nope', { duration: 1 })).toBe(doc);
    expect(updateTimeline(doc, 'constructor', { duration: 1 })).toBe(doc);
    expect(hasTimeline(doc, 'toString')).toBe(false);
  });
});

describe('node animations', () => {
  it('sets and clears the timelines a node plays', () => {
    const { document, timeline } = addTimeline(withNodes(), 'fade');
    const playing = setNodeAnimations(document, 'a', [{ timelineId: timeline.id, trigger: 'in-view' }]);
    expect(playing.nodes.a?.animations).toEqual([{ timelineId: timeline.id, trigger: 'in-view' }]);
    expect(validateDocument(playing)).toBe(true);
    expect(nodesUsingTimeline(playing, timeline.id)).toEqual(['a']);
    const cleared = setNodeAnimations(playing, 'a', []);
    expect(cleared.nodes.a).not.toHaveProperty('animations');
    expect(setNodeAnimations(document, 'missing', [])).toBe(document);
  });

  it('removing a timeline removes every reference to it, and only those', () => {
    const first = addTimeline(withNodes(), 'fade');
    const second = addTimeline(first.document, 'scale');
    let doc = setNodeAnimations(second.document, 'a', [
      { timelineId: first.timeline.id, trigger: 'load' },
      { timelineId: second.timeline.id, trigger: 'hover' },
    ]);
    doc = setNodeAnimations(doc, 'b', [{ timelineId: first.timeline.id, trigger: 'in-view', iterations: 2 }]);

    const removed = removeTimeline(doc, first.timeline.id);
    expect(hasTimeline(removed, first.timeline.id)).toBe(false);
    expect(removed.nodes.a?.animations).toEqual([{ timelineId: second.timeline.id, trigger: 'hover' }]);
    expect(removed.nodes.b).not.toHaveProperty('animations');
    expect(getAnimationReferenceIssues(removed)).toEqual([]);
    expect(doc.nodes.b?.animations).toHaveLength(1);
  });
});

describe('getAnimationReferenceIssues', () => {
  it('lists animations naming a missing timeline without making the document invalid', () => {
    const { document, timeline } = addTimeline(withNodes(), 'fade');
    let doc = setNodeAnimations(document, 'b', [{ timelineId: 'gone/away', trigger: 'load' }]);
    doc = setNodeAnimations(doc, 'a', [{ timelineId: timeline.id, trigger: 'load' }, { timelineId: '__proto__', trigger: 'hover' }]);
    expect(validateDocument(doc)).toBe(true);
    expect(getAnimationReferenceIssues(doc)).toEqual([
      { path: '/nodes/a/animations/1/timelineId', message: 'timeline "__proto__" does not exist', nodeId: 'a' },
      { path: '/nodes/b/animations/0/timelineId', message: 'timeline "gone/away" does not exist', nodeId: 'b' },
    ]);
  });
});

/** A page with a list of two items, a button, a link button and a button inside a link block, and a fade timeline. */
const motionDoc = (plays: Record<string, NodeAnimation[]> = {}): SiteDocument => {
  const nodes: SiteDocument['nodes'] = {
    list: createNode('list', 'container', 'home', 0),
    one: createNode('one', 'text', 'list', 0, { text: '1' }),
    two: createNode('two', 'text', 'list', 1, { text: '2' }),
    menu: createNode('menu', 'button', 'home', 1, { label: 'Menu' }),
    away: createNode('away', 'button', 'home', 2, { label: 'Away', href: '/x' }),
    card: createNode('card', 'interactive', 'home', 3, { kind: 'link', href: '/card' }),
    inner: createNode('inner', 'button', 'card', 0, { label: 'Inner' }),
    empty: createNode('empty', 'frame', 'home', 4),
  };
  for (const [id, animations] of Object.entries(plays)) nodes[id] = { ...nodes[id]!, animations };
  return { ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } }, nodes, animations: { fade: { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }] } } };
};
const fadeOn = (trigger: NodeAnimation['trigger'], extra: Partial<NodeAnimation> = {}): NodeAnimation => ({ timelineId: 'fade', trigger, ...extra });

describe('version 10 plays', () => {
  it('accepts stagger, delay, sources, focus, click and scroll links', () => {
    expect(validateDocument(motionDoc({
      list: [fadeOn('in-view', { stagger: { step: 80, from: 'center' }, delay: -100 }), fadeOn('focus')],
      one: [fadeOn('click', { triggerNodeId: 'menu', iterations: 'infinite' })],
      two: [fadeOn('scroll', { scroll: { source: 'view', range: 'entry', start: 10, end: 90 } })],
      menu: [fadeOn('scroll', { scroll: { source: 'page', start: 0 } })],
    }))).toBe(true);
  });

  it.each<[string, NodeAnimation]>([
    ['a scroll play without a link', fadeOn('scroll')],
    ['a link on another trigger', fadeOn('hover', { scroll: { source: 'view' } })],
    ['iterations on a scroll play', fadeOn('scroll', { iterations: 2, scroll: { source: 'view' } })],
    ['a delay on a scroll play', fadeOn('scroll', { delay: 5, scroll: { source: 'view' } })],
    ['a source on a scroll play', fadeOn('scroll', { triggerNodeId: 'menu', scroll: { source: 'view' } })],
    ['a stagger on a scroll play', fadeOn('scroll', { stagger: { step: 5 }, scroll: { source: 'view' } })],
    ['a source on a load play', fadeOn('load', { triggerNodeId: 'menu' })],
    ['an empty source', fadeOn('hover', { triggerNodeId: '' })],
    ['a negative step', fadeOn('load', { stagger: { step: -1 } })],
    ['a stagger without a step', fadeOn('load', { stagger: {} as never })],
    ['a stagger from the middle', fadeOn('load', { stagger: { step: 1, from: 'middle' as never } })],
    ['a delay past ten minutes', fadeOn('load', { delay: 600_001 })],
    ['a range on a page link', fadeOn('scroll', { scroll: { source: 'page', range: 'entry' } })],
    ['a start past 100', fadeOn('scroll', { scroll: { source: 'view', start: 101 } })],
    ['an unknown link field', fadeOn('scroll', { scroll: { source: 'view', axis: 'x' } as never })],
    ['an unknown trigger', fadeOn('press' as never)],
  ])('refuses %s', (_label, play) => {
    expect(validateDocument(motionDoc({ list: [play] }))).toBe(false);
  });
});

describe('play settings', () => {
  const doc = () => motionDoc({ list: [fadeOn('hover'), fadeOn('load')] });

  it('sets and removes delay, stagger, source and scroll link on one play only', () => {
    let next = setPlayDelay(doc(), 'list', 0, 120);
    next = setStagger(next, 'list', 0, { step: 80 });
    next = setTriggerSource(next, 'list', 0, 'menu');
    expect(next.nodes.list?.animations).toEqual([fadeOn('hover', { delay: 120, stagger: { step: 80 }, triggerNodeId: 'menu' }), fadeOn('load')]);
    next = setTriggerSource(setStagger(setPlayDelay(next, 'list', 0, undefined), 'list', 0, undefined), 'list', 0, undefined);
    expect(next.nodes.list?.animations).toEqual(doc().nodes.list?.animations);
    const scrolling = setScrollLink(setNodeAnimations(doc(), 'list', [fadeOn('scroll', { scroll: { source: 'view' } })]), 'list', 0, { source: 'page' });
    expect(scrolling.nodes.list?.animations).toEqual([fadeOn('scroll', { scroll: { source: 'page' } })]);
    const unchanged = doc();
    expect(setPlayDelay(unchanged, 'list', 5, 1)).toBe(unchanged);
    expect(setPlayDelay(unchanged, 'missing', 0, 1)).toBe(unchanged);
  });

  it('strips what the new trigger forbids when it changes', () => {
    const play = fadeOn('click', { iterations: 2, delay: 50, triggerNodeId: 'menu', stagger: { step: 10 } });
    expect(withTrigger(play, 'scroll')).toEqual(fadeOn('scroll', { scroll: { source: 'view' } }));
    expect(withTrigger(play, 'load')).toEqual(fadeOn('load', { iterations: 2, delay: 50, stagger: { step: 10 } }));
    expect(withTrigger(play, 'hover')).toEqual({ ...play, trigger: 'hover' });
    const scroll = fadeOn('scroll', { scroll: { source: 'page' } });
    expect(withTrigger(scroll, 'scroll')).toEqual(scroll);
    expect(withTrigger(scroll, 'in-view')).toEqual(fadeOn('in-view'));
    expect(validateDocument(motionDoc({ list: [withTrigger(play, 'scroll'), withTrigger(play, 'load')] }))).toBe(true);
  });

  it('lists the buttons that can start a click, in tree order', () => {
    expect(clickSources(motionDoc(), 'home').map((node) => node.id)).toEqual(['menu']);
    const more = motionDoc();
    more.nodes.later = createNode('later', 'button', 'list', 2, { label: 'Later', href: '' });
    expect(clickSources(more, 'home').map((node) => node.id)).toEqual(['later', 'menu']);
  });

  it('starts plays from their own node again when their source is deleted', () => {
    const doc = motionDoc({ one: [fadeOn('hover', { triggerNodeId: 'menu' }), fadeOn('focus', { triggerNodeId: 'list' })], two: [fadeOn('load')] });
    const removed = removeNodeWithDescendants(doc, 'menu');
    expect(removed.nodes.one?.animations).toEqual([fadeOn('hover'), fadeOn('focus', { triggerNodeId: 'list' })]);
    expect(removed.nodes.two).toBe(doc.nodes.two);
    expect(removed.nodes).not.toHaveProperty('menu');
  });
});

describe('getAnimationReferenceIssues for version 10 plays', () => {
  it('points out missing sources, clicks not started by a button and staggers without children', () => {
    const doc = motionDoc({
      list: [fadeOn('in-view', { stagger: { step: 80 } }), fadeOn('hover', { triggerNodeId: 'gone' })],
      one: [fadeOn('click', { triggerNodeId: 'menu' }), fadeOn('click', { triggerNodeId: 'away' }), fadeOn('click', { triggerNodeId: 'inner' }), fadeOn('click')],
      menu: [fadeOn('click'), fadeOn('load', { stagger: { step: 1 } })],
      empty: [fadeOn('load', { stagger: { step: 1 } })],
    });
    expect(validateDocument(doc)).toBe(true);
    const click = 'a click needs a button without a link';
    const stagger = 'a stagger needs an element with children';
    expect(getAnimationReferenceIssues(doc)).toEqual([
      { path: '/nodes/empty/animations/0/stagger', message: stagger, nodeId: 'empty' },
      { path: '/nodes/list/animations/1/triggerNodeId', message: 'node "gone" does not exist', nodeId: 'list' },
      { path: '/nodes/menu/animations/1/stagger', message: stagger, nodeId: 'menu' },
      { path: '/nodes/one/animations/1/triggerNodeId', message: click, nodeId: 'one' },
      { path: '/nodes/one/animations/2/triggerNodeId', message: click, nodeId: 'one' },
      { path: '/nodes/one/animations/3/trigger', message: click, nodeId: 'one' },
    ]);
  });
});
