import { createEmptyDocument, type Node, type NodeAnimation, type SiteDocument, type Timeline } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import {
  addKeyframeAt,
  axisOf,
  barText,
  cueLabel,
  cueLength,
  cuesOf,
  diamondText,
  durationText,
  formatValue,
  lanesOf,
  moveKeyframe,
  moveKeyframeProperty,
  nudgeKey,
  playheadText,
  removeFromLane,
  setDuration,
  setPlayStart,
  setStepFrom,
  snap,
  stepOf,
  stepValue,
  timeOnTrack,
  toPx,
  toValue,
  tracksOf,
  type Cue,
} from './timeline-model';

const fade: Timeline = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 400, delay: 100 };
const custom: Timeline = {
  id: 'custom',
  type: 'custom',
  duration: 1000,
  keyframes: [{ time: 1, properties: { opacity: 1 } }, { time: 0, properties: { opacity: 0, scale: 0.5 } }, { time: 0.5, properties: { scale: 1 } }],
};

/** A page with a list of three texts, a button "Menu", a heading "Hero" and a component "card", with `plays`. */
function makeDoc(plays: Record<string, NodeAnimation[]> = {}): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  const nodes: Node[] = [
    { id: 'list', type: 'container', parentId: 'home', order: 0 },
    { id: 'a', type: 'text', parentId: 'list', order: 0, properties: { text: 'A' } },
    { id: 'b', type: 'text', parentId: 'list', order: 1, properties: { text: 'B' } },
    { id: 'c', type: 'text', parentId: 'list', order: 2, properties: { text: 'C' } },
    { id: 'menu', type: 'button', parentId: 'home', order: 1, properties: { label: 'Menu' } },
    { id: 'hero', type: 'heading', parentId: 'home', order: 2, properties: { text: 'Hero' } },
    { id: 'card', type: 'container', parentId: null, properties: { label: 'Card' } },
    { id: 'inside', type: 'text', parentId: 'card', properties: { text: 'Inside' } },
  ];
  for (const node of nodes) doc.nodes[node.id] = plays[node.id] ? { ...node, animations: plays[node.id] } : node;
  doc.animations = { fade, custom };
  return doc;
}
const cueByKey = (doc: SiteDocument, root: string, key: string): Cue => cuesOf(doc, root).find((cue) => cue.key === key)!;

describe('timeline model: cues and tracks', () => {
  it('groups plays by trigger and source, in layer order, with labels', () => {
    const doc = makeDoc({
      list: [{ timelineId: 'fade', trigger: 'in-view' }],
      a: [{ timelineId: 'fade', trigger: 'in-view', triggerNodeId: 'list' }, { timelineId: 'fade', trigger: 'load' }],
      hero: [{ timelineId: 'fade', trigger: 'click', triggerNodeId: 'menu' }, { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'page' } }, { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'view' } }],
      menu: [{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'fade', trigger: 'hover' }, { timelineId: 'fade', trigger: 'focus' }],
    });
    expect(cuesOf(doc, 'home').map((cue) => [cue.label, cue.plays])).toEqual([
      ["When “container” scrolls into view", [{ nodeId: 'list', index: 0 }, { nodeId: 'a', index: 0 }]],
      ['On load', [{ nodeId: 'a', index: 1 }, { nodeId: 'menu', index: 0 }]],
      ['While “Menu” is hovered', [{ nodeId: 'menu', index: 1 }]],
      ['While “Menu” has focus', [{ nodeId: 'menu', index: 2 }]],
      ['While “Menu” is pressed', [{ nodeId: 'hero', index: 0 }]],
      ['Scrolling: page', [{ nodeId: 'hero', index: 1 }]],
      ['Scrolling: “Hero”', [{ nodeId: 'hero', index: 2 }]],
    ]);
    expect(cueLabel(doc, 'hover', 'gone')).toBe('While “gone” is hovered');
  });

  it('lists a component\'s own plays, its root first, while it is edited', () => {
    const doc = makeDoc({ card: [{ timelineId: 'fade', trigger: 'load' }], inside: [{ timelineId: 'fade', trigger: 'load' }] });
    expect(cuesOf(doc, 'card')[0]!.plays.map((play) => play.nodeId)).toEqual(['card', 'inside']);
    expect(cuesOf(doc, 'home')).toEqual([]);
  });

  it('places each row by its timeline and play delay, counting repeats, an infinite play once', () => {
    const doc = makeDoc({ hero: [{ timelineId: 'fade', trigger: 'load', delay: 50, iterations: 3 }, { timelineId: 'custom', trigger: 'load', iterations: 'infinite', delay: -200 }, { timelineId: 'gone', trigger: 'load' }], menu: [{ timelineId: 'fade', trigger: 'load' }] });
    const tracks = tracksOf(doc, cueByKey(doc, 'home', 'load'));
    expect(tracks.map((track) => [track.nodeId, track.start, track.duration, track.repeats, track.end, track.sharedBy])).toEqual([
      ['menu', 100, 400, 1, 500, 2],
      ['hero', 150, 400, 3, 1350, 2],
      ['hero', -200, 1000, 1, 800, 1],
    ]);
    expect(cueLength(tracks)).toBe(1350);
    expect(axisOf(cueByKey(doc, 'home', 'load'), tracks)).toEqual({ min: -200, max: 1350, unit: 'ms' });
  });

  it('fans a stagger out over the children, with the child nearest the first as the step handle', () => {
    const fan = (from: 'first' | 'last' | 'center') => {
      const doc = makeDoc({ list: [{ timelineId: 'fade', trigger: 'load', stagger: { step: 80, from } }] });
      return tracksOf(doc, cueByKey(doc, 'home', 'load'))[0]!;
    };
    expect(fan('first').children).toEqual([{ nodeId: 'a', offset: 0 }, { nodeId: 'b', offset: 80 }, { nodeId: 'c', offset: 160 }]);
    expect(fan('first').step).toEqual({ nodeId: 'b', factor: 1 });
    expect(fan('first').end).toBe(100 + 400 + 160);
    expect(fan('last').step).toEqual({ nodeId: 'b', factor: 1 });
    expect(fan('center').step).toEqual({ nodeId: 'a', factor: 1 });
    const one = makeDoc({ hero: [{ timelineId: 'fade', trigger: 'load' }] });
    expect(tracksOf(one, cueByKey(one, 'home', 'load'))[0]!.step).toBeUndefined();
  });

  it('puts a scroll cue on a 0–100 % axis, from the link\'s start to its end', () => {
    const doc = makeDoc({ hero: [{ timelineId: 'fade', trigger: 'scroll', scroll: { source: 'view', start: 20, end: 70 } }] });
    const cue = cueByKey(doc, 'home', 'scroll:hero');
    const [track] = tracksOf(doc, cue);
    expect([track!.start, track!.duration, track!.end]).toEqual([20, 50, 70]);
    expect(axisOf(cue, [track!])).toEqual({ min: 0, max: 100, unit: '%' });
  });
});

describe('timeline model: geometry, snapping and keys', () => {
  it('turns values into pixels and back at every zoom', () => {
    const axis = { min: -200, max: 1000, unit: 'ms' as const };
    for (const zoom of [0.5, 1, 4]) expect(toValue(toPx(333, axis, zoom), axis, zoom)).toBeCloseTo(333);
    expect(toPx(-200, axis, 1)).toBe(0);
    expect(toPx(50, { min: 0, max: 100, unit: '%' }, 2)).toBe(600);
  });

  it('snaps to the nearest target within reach, else to the grid', () => {
    expect(snap(123, [], 10)).toBe(120);
    expect(snap(123, [127, 130], 10, 5)).toBe(127);
    expect(snap(123, [140], 10, 5)).toBe(120);
    expect(snap(0.37, [], 1)).toBe(0);
  });

  it('steps by small and big amounts, a tenth of the range, and to the ends', () => {
    const range = { min: 0, max: 1200, small: 10, big: 100 };
    expect(stepValue('ArrowRight', false, 300, range)).toBe(310);
    expect(stepValue('ArrowDown', true, 300, range)).toBe(200);
    expect(stepValue('PageUp', false, 300, range)).toBe(420);
    expect(stepValue('PageDown', false, 50, range)).toBe(0);
    expect(stepValue('Home', false, 300, range)).toBe(0);
    expect(stepValue('End', false, 300, range)).toBe(1200);
    expect(stepValue('x', false, 300, range)).toBeNull();
    expect(stepValue('PageUp', false, 300, { ...range, page: 50 })).toBe(350);
  });

  it('says what each slider is at', () => {
    const doc = makeDoc({ hero: [{ timelineId: 'fade', trigger: 'load', delay: 140 }], menu: [{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'fade', trigger: 'hover' }] });
    const [, hero] = tracksOf(doc, cueByKey(doc, 'home', 'load'));
    expect(playheadText(320, 1200, 'ms')).toBe('320 ms of 1.2 s');
    expect(playheadText(40, 100, '%')).toBe('40 %');
    expect(barText(hero!, 'ms')).toBe('Hero, fade, starts at 240 ms');
    expect(durationText(hero!)).toBe('400 ms, shared by 2 elements');
    expect(durationText({ ...hero!, sharedBy: 1 })).toBe('400 ms');
    expect(diamondText('opacity', 0.4, 600, 'ms')).toBe('opacity keyframe at 40 %, 240 ms');
    expect(diamondText(null, 1, 600, 'ms')).toBe('Keyframe at 100 %, 600 ms');
    expect(diamondText('opacity', 0.4, 50, '%')).toBe('opacity keyframe at 40 %');
    expect(formatValue(-1500)).toBe('-1.5 s');
  });

  it('groups repeated nudges of one slider under one key', () => {
    const doc = makeDoc({ hero: [{ timelineId: 'fade', trigger: 'load' }] });
    const [track] = tracksOf(doc, cueByKey(doc, 'home', 'load'));
    expect([nudgeKey.delay(track!), nudgeKey.step(track!), nudgeKey.duration(track!)]).toEqual(['animation:hero:delay-0', 'animation:hero:step-0', 'timeline:fade:duration']);
    expect([nudgeKey.frame('fade', 2), nudgeKey.property('fade', 'opacity')]).toEqual(['timeline:fade:keyframe-2-time', 'timeline:fade:opacity-time']);
  });
});

describe('timeline model: edits', () => {
  const frames = (doc: SiteDocument) => doc.animations.custom!.keyframes;

  it('lists a lane of every frame and one per property, in time order', () => {
    expect(lanesOf(custom)).toEqual([
      { property: null, diamonds: [{ index: 1, time: 0 }, { index: 2, time: 0.5 }, { index: 0, time: 1 }] },
      { property: 'opacity', diamonds: [{ index: 1, time: 0 }, { index: 0, time: 1 }] },
      { property: 'scale', diamonds: [{ index: 1, time: 0 }, { index: 2, time: 0.5 }] },
    ]);
  });

  it('moves a whole keyframe, merging into one at the same time with its own properties winning', () => {
    const doc = makeDoc();
    expect(frames(moveKeyframe(doc, 'custom', 2, 0.25))[2]).toEqual({ time: 0.25, properties: { scale: 1 } });
    expect(frames(moveKeyframe(doc, 'custom', 2, 0))).toEqual([{ time: 1, properties: { opacity: 1 } }, { time: 0, properties: { opacity: 0, scale: 1 } }]);
    expect(moveKeyframe(doc, 'custom', 2, 0.5)).toBe(doc);
    expect(moveKeyframe(doc, 'custom', 9, 0.5)).toBe(doc);
    expect(frames(moveKeyframe(doc, 'custom', 2, 1.7))[1]).toEqual({ time: 0, properties: { opacity: 0, scale: 0.5 } });
  });

  it('moves one property, splitting it from its frame and merging into another', () => {
    const doc = makeDoc();
    expect(frames(moveKeyframeProperty(doc, 'custom', 1, 'scale', 0.25))).toEqual([
      { time: 1, properties: { opacity: 1 } },
      { time: 0, properties: { opacity: 0 } },
      { time: 0.5, properties: { scale: 1 } },
      { time: 0.25, properties: { scale: 0.5 } },
    ]);
    expect(frames(moveKeyframeProperty(doc, 'custom', 1, 'opacity', 0.5))).toEqual([
      { time: 1, properties: { opacity: 1 } },
      { time: 0, properties: { scale: 0.5 } },
      { time: 0.5, properties: { scale: 1, opacity: 0 } },
    ]);
    // A frame with only this property moves whole.
    expect(frames(moveKeyframeProperty(doc, 'custom', 2, 'scale', 0.75))[2]).toEqual({ time: 0.75, properties: { scale: 1 } });
    expect(moveKeyframeProperty(doc, 'custom', 1, 'scale', 0)).toBe(doc);
    expect(moveKeyframeProperty(doc, 'custom', 2, 'opacity', 0.1)).toBe(doc);
  });

  it('adds a keyframe at the playhead and removes one from a lane', () => {
    const doc = makeDoc();
    expect(frames(addKeyframeAt(doc, 'custom', 0.3, 'opacity')).at(-1)).toEqual({ time: 0.3, properties: { opacity: 1 } });
    expect(frames(addKeyframeAt(doc, 'custom', 0.5, 'opacity'))[2]).toEqual({ time: 0.5, properties: { scale: 1, opacity: 1 } });
    expect(addKeyframeAt(doc, 'custom', 0.5, 'scale')).toBe(doc);
    expect(frames(addKeyframeAt(doc, 'custom', 0.3, null)).at(-1)).toEqual({ time: 0.3, properties: {} });
    expect(addKeyframeAt(doc, 'custom', 1, null)).toBe(doc);
    expect(frames(removeFromLane(doc, 'custom', 1, 'scale'))[1]).toEqual({ time: 0, properties: { opacity: 0 } });
    expect(frames(removeFromLane(doc, 'custom', 1, null))).toHaveLength(2);
    expect(removeFromLane(doc, 'fade', 0, null)).toBe(doc);
    expect(removeFromLane(doc, 'gone', 0, null)).toBe(doc);
  });

  it('moves a play by its own delay, sets the shared duration, and a stagger\'s step', () => {
    const doc = makeDoc({ list: [{ timelineId: 'fade', trigger: 'load', stagger: { step: 80 } }], hero: [{ timelineId: 'fade', trigger: 'load', delay: 40 }] });
    const [list, hero] = tracksOf(doc, cueByKey(doc, 'home', 'load'));
    expect(setPlayStart(doc, hero!, 250).nodes.hero!.animations![0]!.delay).toBe(150);
    expect(setPlayStart(doc, hero!, 100).nodes.hero!.animations![0]).toEqual({ timelineId: 'fade', trigger: 'load' });
    expect(setPlayStart(doc, hero!, 100).animations.fade).toBe(fade);
    expect(setDuration(doc, hero!, 812.4).animations.fade!.duration).toBe(812);
    expect(stepOf(setStepFrom(doc, list!, 120.6), list!)).toBe(121);
    expect(setStepFrom(doc, hero!, 50)).toBe(doc);
    expect(timeOnTrack(hero!, 340)).toBe(0.5);
    expect(timeOnTrack(hero!, 5000)).toBe(1);
    expect(timeOnTrack({ ...hero!, duration: 0 }, 340)).toBe(0);
  });
});
