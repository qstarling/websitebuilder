import { createEmptyDocument, getNodeErrors, removeTimeline, validateDocument, type SiteDocument } from '@portfolio-blog/document';
import { ANIMATABLE_PROPERTIES, keyframeValueProblem } from '@portfolio-blog/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TRIGGERS,
  addKeyframe,
  canStagger,
  isFocusable,
  parsePercent,
  parsePlayDelay,
  parseStep,
  patchScrollLink,
  treeRoot,
  triggerSources,
  attachNewTimeline,
  attachTimeline,
  detachAnimation,
  listTimelines,
  parseDelay,
  parseDuration,
  parseIterations,
  parseKeyframeTime,
  playLength,
  releaseNote,
  startsHidden,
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
import { animationPreviewCss, stopAnimation } from './animation-preview';
import { SCROLL_PREVIEW_MS, playAnimation, replayAnimation } from './animation-playback';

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

  it('reads a stagger step, an extra delay and a percentage, empty meaning the default where there is one', () => {
    expect(parseStep('80')).toEqual({ ok: true, value: 80 });
    expect(['', '-1', '10001', 'x'].map((text) => parseStep(text).ok)).toEqual([false, false, false, false]);
    expect(parsePlayDelay('')).toEqual({ ok: true, value: undefined });
    expect(parsePlayDelay('-120')).toEqual({ ok: true, value: -120 });
    expect(parsePlayDelay('600001').ok).toBe(false);
    expect(parsePercent(' ')).toEqual({ ok: true, value: undefined });
    expect(parsePercent('37.5')).toEqual({ ok: true, value: 37.5 });
    expect(['-1', '101', 'half'].map((text) => parsePercent(text).ok)).toEqual([false, false, false]);
  });

  it('offers every trigger, labelled', () => {
    expect(TRIGGERS.map((trigger) => trigger.value)).toEqual(['in-view', 'load', 'hover', 'focus', 'click', 'scroll']);
    expect(TRIGGERS.find((trigger) => trigger.value === 'click')?.label).toBe('While a button is pressed');
  });

  it('refuses a scroll link that would start after it ends, and drops a page link\'s range', () => {
    expect(patchScrollLink({ source: 'view', start: 20 }, { end: 60 })).toEqual({ ok: true, value: { source: 'view', start: 20, end: 60 } });
    expect(patchScrollLink({ source: 'view', end: 30 }, { start: 30 })).toEqual({ ok: false, reason: 'the start must come before the end' });
    expect(patchScrollLink({ source: 'view', range: 'entry', start: 5 }, { source: 'page', start: undefined })).toEqual({ ok: true, value: { source: 'page' } });
  });
});

describe('what can start a play', () => {
  const doc = (): SiteDocument => {
    const next = docWithBox();
    next.nodes.list = { id: 'list', type: 'container', parentId: 'home', order: 1 };
    next.nodes.item = { id: 'item', type: 'text', parentId: 'list', properties: { text: 'Item' } };
    next.nodes.menu = { id: 'menu', type: 'button', parentId: 'home', order: 2, properties: { label: 'Menu' } };
    next.nodes.away = { id: 'away', type: 'button', parentId: 'home', order: 3, properties: { label: 'Away', href: '/x' } };
    next.nodes.card = { id: 'card', type: 'container', parentId: null };
    next.nodes.inner = { id: 'inner', type: 'button', parentId: 'card', properties: { label: 'Inner' } };
    return next;
  };

  it('lists the other elements of the page, or of the component, and only plain buttons for a click', () => {
    expect(treeRoot(doc(), 'item')).toBe('home');
    expect(treeRoot(doc(), 'inner')).toBe('card');
    expect(triggerSources(doc(), 'item', 'hover').map((node) => node.id)).toEqual(['box', 'list', 'menu', 'away']);
    expect(triggerSources(doc(), 'item', 'click').map((node) => node.id)).toEqual(['menu']);
    expect(triggerSources(doc(), 'menu', 'click')).toEqual([]);
    expect(triggerSources(doc(), 'card', 'click').map((node) => node.id)).toEqual(['inner']);
  });

  it('staggers only over containers, and knows which elements take focus themselves', () => {
    const { list, item, menu } = doc().nodes;
    expect([list!, item!, menu!].map(canStagger)).toEqual([true, false, false]);
    expect(isFocusable(menu!)).toBe(true);
    expect(isFocusable({ id: 'l', type: 'interactive', parentId: 'home', properties: { kind: 'link' } })).toBe(true);
    expect(isFocusable(list!)).toBe(false);
  });
});

describe('click plays released', () => {
  it('says a click play ends at its first keyframe, hidden when that frame hides it, and an infinite one stops', () => {
    const doc = createEmptyDocument();
    doc.animations.fade = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }] };
    doc.animations.shown = { id: 'shown', type: 'custom', keyframes: [{ time: 0, properties: { opacity: 0.5 } }, { time: 1, properties: { opacity: 1 } }] };
    doc.animations.hidden = { id: 'hidden', type: 'custom', keyframes: [{ time: 1, properties: { opacity: 1 } }, { time: 0, properties: { opacity: '0' } }] };
    expect(startsHidden(doc.animations.fade!)).toBe(true);
    expect(startsHidden(doc.animations.shown!)).toBe(false);
    expect(startsHidden(doc.animations.hidden!)).toBe(true);
    expect(releaseNote(doc, { timelineId: 'hidden', trigger: 'click' })).toContain('so the element ends hidden');
    expect(releaseNote(doc, { timelineId: 'shown', trigger: 'click' })).toBe('Released, it plays backwards and stays at its first keyframe.');
    expect(releaseNote(doc, { timelineId: 'gone', trigger: 'click' })).toBe('Released, it plays backwards and stays at its first keyframe.');
    expect(releaseNote(doc, { timelineId: 'fade', trigger: 'click', iterations: 'infinite' })).toMatch(/^Released, it stops/);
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

  it('plays a scroll play for a second, since it has no length of its own', () => {
    vi.useFakeTimers();
    const { doc, id } = playing();
    expect(playAnimation(doc, 'box', id, true)).toBe(true);
    expect(animationPreviewCss()).toContain(`${SCROLL_PREVIEW_MS}ms`);
    vi.advanceTimersByTime(playLength({ ...doc.animations[id]!, duration: SCROLL_PREVIEW_MS }) + 99);
    expect(animationPreviewCss()).not.toBe('');
    vi.advanceTimersByTime(1);
    expect(animationPreviewCss()).toBe('');
  });

  it('replays after an edit unless the editor\'s user prefers reduced motion', () => {
    const { doc, id } = playing();
    expect(replayAnimation(doc, 'box', id)).toBe(true);
    stopAnimation();
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    try {
      expect(replayAnimation(doc, 'box', id)).toBe(false);
      expect(animationPreviewCss()).toBe('');
      expect(playAnimation(doc, 'box', id)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('plays nothing for a timeline that is gone', () => {
    const { doc, id } = playing();
    expect(playAnimation(removeTimeline(doc, id), 'box', id)).toBe(false);
    expect(animationPreviewCss()).toBe('');
  });
});
