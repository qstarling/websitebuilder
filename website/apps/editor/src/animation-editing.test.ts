import { createEmptyDocument, getNodeErrors, removeTimeline, validateDocument, type SiteDocument } from '@portfolio-blog/document';
import { ANIMATABLE_PROPERTIES, keyframeValueProblem } from '@portfolio-blog/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addKeyframe,
  attachNewTimeline,
  attachTimeline,
  detachAnimation,
  listTimelines,
  parseDelay,
  parseDuration,
  parseIterations,
  parseKeyframeTime,
  playLength,
  playsTimeline,
  removeKeyframe,
  setKeyframeTime,
  setKeyframeValue,
  setTimelineType,
  startingValue,
  timelineLabel,
  unusedProperties,
  updateNodeAnimation,
  usesPresetMotion,
} from './animation-editing';
import { animationPreviewCss, playAnimation, stopAnimation } from './animation-preview';

function docWithBox(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.box = { id: 'box', type: 'text', parentId: 'home', properties: { text: 'Hi' } };
  return doc;
}

/** A document whose box plays a new timeline of `type`, and that timeline's id. */
function playing(type: Parameters<typeof attachNewTimeline>[2] = 'fade') {
  const { document, timelineId } = attachNewTimeline(docWithBox(), 'box', type, 'in-view');
  return { doc: document, id: timelineId };
}

describe('what a node plays', () => {
  it('attaches a new timeline with a trigger, and the result is valid', () => {
    const { doc, id } = playing('slide');
    expect(doc.nodes.box?.animations).toEqual([{ timelineId: id, trigger: 'in-view' }]);
    expect(doc.animations[id]?.type).toBe('slide');
    expect(getNodeErrors(doc.nodes.box, 'box')).toEqual([]);
    expect(validateDocument(doc)).toBe(true);
    expect(playsTimeline(doc.nodes.box!, id)).toBe(true);
  });

  it('attaches an existing timeline again, with another trigger', () => {
    const { doc, id } = playing();
    const twice = attachTimeline(doc, 'box', id, 'hover');
    expect(twice.nodes.box?.animations).toEqual([{ timelineId: id, trigger: 'in-view' }, { timelineId: id, trigger: 'hover' }]);
  });

  it('changes one animation, and drops iterations set back to the default', () => {
    const { doc, id } = playing();
    const three = updateNodeAnimation(doc, 'box', 0, { trigger: 'load', iterations: 3 });
    expect(three.nodes.box?.animations).toEqual([{ timelineId: id, trigger: 'load', iterations: 3 }]);
    expect(updateNodeAnimation(three, 'box', 0, { iterations: undefined }).nodes.box?.animations).toEqual([{ timelineId: id, trigger: 'load' }]);
    expect(updateNodeAnimation(three, 'box', 5, { trigger: 'hover' })).toBe(three);
  });

  it('detaches an animation and keeps the timeline', () => {
    const { doc, id } = playing();
    const detached = detachAnimation(doc, 'box', 0);
    expect(detached.nodes.box).not.toHaveProperty('animations');
    expect(detached.animations[id]).toBeDefined();
  });
});

describe('timelines', () => {
  it('lists timelines by id and labels them', () => {
    const { doc } = playing('scale');
    const more = attachNewTimeline(doc, 'box', 'custom', 'load').document;
    const ids = listTimelines(more).map((timeline) => timeline.id);
    expect(ids).toEqual([...ids].sort());
    const scale = listTimelines(more).find((timeline) => timeline.type === 'scale')!;
    expect(timelineLabel(scale)).toBe(`${scale.id} · Scale · 600 ms`);
  });

  it('works out how long one play lasts, a negative delay counting as none', () => {
    const { doc, id } = playing();
    const timeline = doc.animations[id]!;
    expect(playLength({ ...timeline, duration: 400, delay: 250 })).toBe(650);
    expect(playLength({ ...timeline, duration: 400, delay: -100 })).toBe(400);
    expect(playLength({ id: 't', type: 'fade', keyframes: [{ time: 0, properties: {} }] })).toBe(600);
  });

  it('gives a preset switched to custom keyframes to edit, and keeps edited ones', () => {
    const { doc, id } = playing();
    expect(usesPresetMotion(doc.animations[id]!)).toBe(true);
    const custom = setTimelineType(doc, id, 'custom');
    expect(custom.animations[id]?.keyframes).toEqual([{ time: 0, properties: { opacity: 0 } }, { time: 1, properties: { opacity: 1 } }]);
    expect(usesPresetMotion(custom.animations[id]!)).toBe(false);
    const back = setTimelineType(custom, id, 'rotate');
    expect(back.animations[id]?.keyframes).toEqual(custom.animations[id]?.keyframes);
    expect(setTimelineType(doc, 'constructor', 'fade')).toBe(doc);
  });

  it('adds keyframes at free times, keeps at least one, and edits time and values', () => {
    const { doc, id } = playing();
    let next = addKeyframe(doc, id);
    next = addKeyframe(next, id);
    expect(next.animations[id]?.keyframes.map((frame) => frame.time)).toEqual([0, 1, 0.5]);
    next = setKeyframeTime(next, id, 2, 0.4);
    next = setKeyframeValue(next, id, 2, 'opacity', 0.5);
    next = setKeyframeValue(next, id, 2, 'translate', '0 8px');
    expect(next.animations[id]?.keyframes[2]).toEqual({ time: 0.4, properties: { opacity: 0.5, translate: '0 8px' } });
    next = setKeyframeValue(next, id, 2, 'opacity', undefined);
    expect(next.animations[id]?.keyframes[2]?.properties).toEqual({ translate: '0 8px' });
    expect(validateDocument(next)).toBe(true);

    const single = doc.animations[id]!.keyframes;
    expect(removeKeyframe(doc, id, 0).animations[id]?.keyframes).toEqual(single);
    expect(removeKeyframe(next, id, 1).animations[id]?.keyframes.map((frame) => frame.time)).toEqual([0, 0.4]);
  });

  it('offers the animatable properties a keyframe does not set yet, each with a value the renderer writes', () => {
    expect(unusedProperties({ time: 0, properties: { opacity: 0, backgroundColor: 'red' } })).toEqual(
      ANIMATABLE_PROPERTIES.filter((property) => property !== 'opacity' && property !== 'background-color'),
    );
    for (const property of ANIMATABLE_PROPERTIES) {
      expect(keyframeValueProblem(property, startingValue(property), createEmptyDocument().tokens), property).toBeNull();
    }
  });
});

describe('fields', () => {
  it.each([
    ['400', 400],
    [' 0 ', 0],
    ['1.5', 1.5],
  ])('reads the duration %j', (text, value) => {
    expect(parseDuration(text)).toEqual({ ok: true, value });
  });

  it.each(['', 'abc', '-1', '600001', 'Infinity'])('refuses the duration %j', (text) => {
    expect(parseDuration(text).ok).toBe(false);
  });

  it('allows a negative delay, and keyframe times only from 0 to 1', () => {
    expect(parseDelay('-200')).toEqual({ ok: true, value: -200 });
    expect(parseDelay('x').ok).toBe(false);
    expect(parseKeyframeTime('0.25')).toEqual({ ok: true, value: 0.25 });
    expect(parseKeyframeTime('1.1').ok).toBe(false);
    expect(parseKeyframeTime('-0.1').ok).toBe(false);
  });

  it.each([
    ['', undefined],
    ['3', 3],
    ['Infinite', 'infinite'],
  ])('reads the iterations %j', (text, value) => {
    expect(parseIterations(text)).toEqual({ ok: true, value });
  });

  it.each(['0', '1.5', '1001', 'forever'])('refuses the iterations %j', (text) => {
    expect(parseIterations(text).ok).toBe(false);
  });
});

describe('the canvas preview', () => {
  afterEach(() => {
    stopAnimation();
    vi.useRealTimers();
  });

  it('plays a timeline on a node, restarts it under a new name, and stops when it is over', () => {
    vi.useFakeTimers();
    const { doc, id } = playing();
    expect(playAnimation(doc, 'box', id)).toBe(true);
    const first = animationPreviewCss();
    expect(first).toMatch(/^@keyframes pb-preview-\d+ \{/);
    expect(first).toContain('html [data-node-id="box"] { animation: pb-preview-');
    expect(playAnimation(doc, 'box', id)).toBe(true);
    expect(animationPreviewCss()).not.toBe(first);
    vi.advanceTimersByTime(playLength(doc.animations[id]!) + 100);
    expect(animationPreviewCss()).toBe('');
  });

  it('plays nothing for a timeline that is gone', () => {
    const { doc, id } = playing();
    expect(playAnimation(removeTimeline(doc, id), 'box', id)).toBe(false);
    expect(animationPreviewCss()).toBe('');
  });
});
