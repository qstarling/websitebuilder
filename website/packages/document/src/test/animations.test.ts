import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIMELINE_DURATION,
  addTimeline,
  createEmptyDocument,
  createNode,
  getAnimationReferenceIssues,
  hasTimeline,
  nodesUsingTimeline,
  removeTimeline,
  setNodeAnimations,
  updateTimeline,
  validateDocument,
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
