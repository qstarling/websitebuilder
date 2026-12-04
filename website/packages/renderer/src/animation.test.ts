import { describe, expect, it } from 'vitest';
import type { NodeAnimation, Timeline } from '@portfolio-blog/schema-ts';
import {
  IN_VIEW_SCRIPT,
  keyframeValueProblem,
  keyframesName,
  parseEasing,
  previewAnimationCss,
  renderHtmlDocument,
  renderPage,
} from './index.js';
import { count, makeDoc, node, tokens } from './test/fixtures.js';

const codes = (warnings: { code: string }[]) => warnings.map((w) => w.code);

const fade: Timeline = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 400, delay: 100, easing: 'ease-out' };

/** A page whose `title` heading plays `animations`, with `timelines` in the document. */
function animated(animations: NodeAnimation[], timelines: Timeline[] = [fade]) {
  return makeDoc(
    [node('title', 'heading', 'home', { properties: { text: 'Hi' }, animations })],
    { animations: Object.fromEntries(timelines.map((timeline) => [timeline.id, timeline])) },
  );
}

const MOTION = '@media screen and (prefers-reduced-motion: no-preference)';

/** The rules inside the motion guard (`hover` false) or its hover-only twin (`hover` true), one per line. */
function motionRules(css: string, hover = false): string[] {
  const query = hover ? `${MOTION} and (hover: hover)` : MOTION;
  const start = css.indexOf(`${query} {\n`);
  if (start < 0) return [];
  const body = css.slice(start + query.length + 3);
  return body.slice(0, body.indexOf('\n}')).split('\n').map((line) => line.trim());
}

describe('animations: keyframes', () => {
  it('gives a preset with empty keyframes its built-in motion', () => {
    const presets: [Timeline['type'], string][] = [
      ['fade', '@keyframes pb-anim-t {\n  0% { opacity: 0; }\n  100% { opacity: 1; }\n}'],
      ['slide', '@keyframes pb-anim-t {\n  0% { opacity: 0; translate: 0 24px; }\n  100% { opacity: 1; translate: 0 0; }\n}'],
      ['scale', '@keyframes pb-anim-t {\n  0% { opacity: 0; scale: 0.9; }\n  100% { opacity: 1; scale: 1; }\n}'],
      ['rotate', '@keyframes pb-anim-t {\n  0% { opacity: 0; rotate: -12deg; }\n  100% { opacity: 1; rotate: 0deg; }\n}'],
    ];
    for (const [type, keyframes] of presets) {
      const { css, warnings } = renderPage(animated([{ timelineId: 't', trigger: 'load' }], [{ id: 't', type, keyframes: [{ time: 0, properties: {} }] }]), 'home');
      expect(css, type).toContain(keyframes);
      expect(warnings).toEqual([]);
    }
  });

  it('writes keyframes as given, sorted by time, with later frames at the same time winning', () => {
    const timeline: Timeline = {
      id: 'pop',
      type: 'custom',
      keyframes: [
        { time: 1, properties: { opacity: 1, scale: 1 } },
        { time: 0, properties: { opacity: 0, rotate: 45, translate: '0 10px' } },
        { time: 0.333, properties: { backgroundColor: 'primary' } },
        { time: 0, properties: { opacity: 0.5 } },
      ],
    };
    const { css } = renderPage(animated([{ timelineId: 'pop', trigger: 'load' }], [timeline]), 'home');
    expect(css).toContain(
      '@keyframes pb-anim-pop {\n' +
        '  0% { opacity: 0.5; rotate: 45deg; translate: 0 10px; }\n' +
        '  33.3% { background-color: var(--color-primary); }\n' +
        '  100% { opacity: 1; scale: 1; }\n' +
        '}',
    );
  });

  it('uses the given keyframes of a preset when it has any', () => {
    const timeline: Timeline = { id: 'f', type: 'fade', keyframes: [{ time: 0, properties: { opacity: 0.2 } }] };
    const { css } = renderPage(animated([{ timelineId: 'f', trigger: 'load' }], [timeline]), 'home');
    expect(css).toContain('@keyframes pb-anim-f {\n  0% { opacity: 0.2; }\n}');
  });

  it('never lets a keyframe inject CSS: unknown properties and unsafe values are skipped with a warning', () => {
    const timeline: Timeline = {
      id: 'evil',
      type: 'custom',
      keyframes: [
        { time: 0, properties: { opacity: '0; } body { display: none', position: 'fixed', color: 'red}</style><script>', filter: 'url(https://x.test/a.svg)' } },
        { time: 1, properties: { opacity: 1 } },
      ],
    };
    const { css, warnings } = renderPage(animated([{ timelineId: 'evil', trigger: 'load' }], [timeline]), 'home');
    expect(css).toContain('@keyframes pb-anim-evil {\n  100% { opacity: 1; }\n}');
    expect(css).not.toMatch(/display: none|position: fixed|<\/style>|url\(/);
    expect(codes(warnings)).toEqual(['invalid-animation', 'invalid-animation', 'invalid-animation', 'invalid-animation']);
  });

  it('skips keyframes outside 0..1, and a timeline left with nothing to animate', () => {
    const timeline: Timeline = { id: 'odd', type: 'custom', keyframes: [{ time: 2, properties: { opacity: 1 } }, { time: 0, properties: {} }] };
    const { css, warnings } = renderPage(animated([{ timelineId: 'odd', trigger: 'load' }], [timeline]), 'home');
    expect(css).not.toContain('@keyframes');
    expect(css).not.toContain('animation');
    expect(codes(warnings)).toEqual(['invalid-animation', 'invalid-animation']);
  });

  it('names keyframes after the timeline id, so no id can break out of the name or share one', () => {
    expect(keyframesName('fade-in')).toBe('pb-anim-fade-in');
    expect(keyframesName('a b')).toBe('pb-anim-a_20_b');
    expect(keyframesName('a_20_b')).toBe('pb-anim-a_5f_20_5f_b');
    expect(keyframesName('x{}</style>')).toBe('pb-anim-x_7b__7d__3c__2f_style_3e_');
    expect(keyframesName('日')).toMatch(/^pb-anim-[A-Za-z0-9_-]+$/);
  });

  it('says why a keyframe value would be skipped, for editors', () => {
    expect(keyframeValueProblem('opacity', 0.5, tokens)).toBeNull();
    expect(keyframeValueProblem('backgroundColor', 'primary', tokens)).toBeNull();
    expect(keyframeValueProblem('width', 10, tokens)).toMatch(/cannot be animated/);
    expect(keyframeValueProblem('opacity', '1; color: red', tokens)).toMatch(/not a safe CSS value/);
  });
});

describe('animations: timing', () => {
  it.each([
    ['linear', 'linear'],
    [' Ease-In-Out ', 'ease-in-out'],
    ['cubic-bezier(0.2, -0.5, .8, 1.5)', 'cubic-bezier(0.2, -0.5, 0.8, 1.5)'],
    ['steps(4)', 'steps(4)'],
    ['steps(3, jump-none)', 'steps(3, jump-none)'],
  ])('accepts the easing %s', (input, css) => {
    expect(parseEasing(input)).toEqual({ ok: true, css });
  });

  it.each([
    'bounce',
    'cubic-bezier(1.2, 0, 0, 1)',
    'cubic-bezier(0, 0, 1)',
    'cubic-bezier(0, 0, 1, 1); color: red',
    'steps(0)',
    'steps(1, jump-none)',
    'steps(2, sideways)',
    'var(--x)',
    '',
  ])('rejects the easing %s', (input) => {
    expect(parseEasing(input).ok).toBe(false);
  });

  it('falls back to defaults for a bad duration, delay or easing, with warnings', () => {
    const timeline = { id: 'bad', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: -1, delay: Number.NaN, easing: 'wobble' } as Timeline;
    const { css, warnings } = renderPage(animated([{ timelineId: 'bad', trigger: 'load', iterations: 0 }], [timeline]), 'home');
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { animation: pb-anim-bad 600ms ease 0ms 1 both; }']);
    expect(codes(warnings)).toEqual(['invalid-animation', 'invalid-animation', 'invalid-animation', 'invalid-animation']);
  });

  it('writes duration, easing, delay and iterations into the shorthand', () => {
    const { css } = renderPage(animated([{ timelineId: 'fade', trigger: 'load', iterations: 'infinite' }]), 'home');
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { animation: pb-anim-fade 400ms ease-out 100ms infinite both; }']);
  });
});

describe('animations: triggers', () => {
  it('plays a load animation on the element, inside the reduced-motion guard only', () => {
    const { html, css, inView } = renderPage(animated([{ timelineId: 'fade', trigger: 'load' }]), 'home');
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { animation: pb-anim-fade 400ms ease-out 100ms 1 both; }']);
    expect(count(css, 'animation:')).toBe(1);
    expect(css.indexOf(MOTION)).toBeLessThan(css.indexOf('animation:'));
    expect(css).not.toContain('(hover: hover)');
    expect(html).not.toContain('data-pb-in-view');
    expect(inView).toBeUndefined();
  });

  it('plays a hover animation while hovered, keeping a load animation in the list', () => {
    const timelines: Timeline[] = [fade, { id: 'grow', type: 'scale', keyframes: [{ time: 0, properties: {} }] }];
    const { css } = renderPage(animated([{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'grow', trigger: 'hover', iterations: 2 }], timelines), 'home');
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { animation: pb-anim-fade 400ms ease-out 100ms 1 both; }']);
    // Only where a pointer really hovers: on a touch screen `:hover` sticks after a tap.
    expect(motionRules(css, true)).toEqual([
      '[data-node-id="title"]:hover { animation: pb-anim-fade 400ms ease-out 100ms 1 both, pb-anim-grow 600ms ease 0ms 2 both; }',
    ]);
  });

  it('holds an in-view animation only once the script has marked the page, and marks the element for it', () => {
    const { html, css, inView } = renderPage(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home');
    expect(html).toContain('<h2 data-node-id="title" class="pb-node pb-heading" data-pb-in-view="">Hi</h2>');
    expect(inView).toBe(true);
    const shorthand = 'pb-anim-fade 400ms ease-out 100ms 1 both';
    expect(motionRules(css)).toEqual([
      `.pb-in-view-ready [data-node-id="title"] { animation: ${shorthand}; animation-play-state: paused; }`,
      `.pb-in-view-ready [data-node-id="title"].pb-in-view { animation: ${shorthand}; }`,
    ]);
    // Nothing applies to the element itself, so without the script it is shown as it is.
    expect(css).not.toMatch(/^\s*\[data-node-id="title"\] \{ animation/m);
  });

  it('combines every trigger with one winning rule per state', () => {
    const timelines: Timeline[] = [fade, { id: 'spin', type: 'rotate', keyframes: [{ time: 0, properties: {} }] }, { id: 'up', type: 'slide', keyframes: [{ time: 0, properties: {} }] }];
    const { css } = renderPage(
      animated([{ timelineId: 'up', trigger: 'in-view' }, { timelineId: 'fade', trigger: 'load' }, { timelineId: 'spin', trigger: 'hover' }], timelines),
      'home',
    );
    const up = 'pb-anim-up 600ms ease 0ms 1 both';
    const load = 'pb-anim-fade 400ms ease-out 100ms 1 both';
    const spin = 'pb-anim-spin 600ms ease 0ms 1 both';
    const sel = '[data-node-id="title"]';
    expect(motionRules(css)).toEqual([
      `${sel} { animation: ${load}; }`,
      `.pb-in-view-ready ${sel} { animation: ${up}, ${load}; animation-play-state: paused, running; }`,
      `.pb-in-view-ready ${sel}.pb-in-view { animation: ${up}, ${load}; }`,
    ]);
    expect(motionRules(css, true)).toEqual([
      `${sel}:hover { animation: ${load}, ${spin}; }`,
      `.pb-in-view-ready ${sel}:hover { animation: ${up}, ${load}, ${spin}; animation-play-state: paused, running, running; }`,
      `.pb-in-view-ready ${sel}.pb-in-view:hover { animation: ${up}, ${load}, ${spin}; }`,
    ]);
  });

  it('writes each timeline\'s keyframes once, however many nodes play it', () => {
    const doc = makeDoc(
      [
        node('a', 'text', 'home', { order: 0, animations: [{ timelineId: 'fade', trigger: 'load' }] }),
        node('b', 'text', 'home', { order: 1, animations: [{ timelineId: 'fade', trigger: 'hover' }] }),
      ],
      { animations: { fade } },
    );
    const { css } = renderPage(doc, 'home');
    expect(count(css, '@keyframes pb-anim-fade')).toBe(1);
    expect(motionRules(css)).toHaveLength(1);
    expect(motionRules(css, true)).toHaveLength(1);
  });

  it('animates a component once however many instances show it, and marks every copy', () => {
    const doc = makeDoc(
      [
        node('card', 'container', null, { animations: [{ timelineId: 'fade', trigger: 'in-view' }] }),
        node('one', 'component', 'home', { order: 0, properties: { component: 'card' } }),
        node('two', 'component', 'home', { order: 1, properties: { component: 'card' } }),
      ],
      { animations: { fade } },
    );
    const { html, css, warnings } = renderPage(doc, 'home');
    expect(count(html, 'data-pb-in-view')).toBe(2);
    expect(count(css, '.pb-in-view-ready [data-node-id="card"] {')).toBe(1);
    expect(warnings).toEqual([]);
  });

  it('skips an animation naming a missing timeline, or malformed, with a warning', () => {
    const doc = makeDoc(
      [node('title', 'heading', 'home', { animations: [{ timelineId: 'gone', trigger: 'load' }, { timelineId: '__proto__', trigger: 'hover' }, { timelineId: 'fade', trigger: 'click' } as unknown as NodeAnimation] })],
      { animations: { fade } },
    );
    const { css, warnings } = renderPage(doc, 'home');
    expect(css).not.toContain('animation');
    expect(warnings).toEqual([
      { code: 'missing-timeline', message: 'Animation references missing timeline "gone"; it was skipped.', nodeId: 'title' },
      { code: 'missing-timeline', message: 'Animation references missing timeline "__proto__"; it was skipped.', nodeId: 'title' },
      { code: 'invalid-animation', message: 'An animation needs a timelineId and a trigger (load, hover or in-view); it was skipped.', nodeId: 'title' },
    ]);
  });

  it('escapes node ids in animation selectors', () => {
    const doc = makeDoc([node('a"]{}', 'text', 'home', { animations: [{ timelineId: 'fade', trigger: 'load' }] })], { animations: { fade } });
    const { css } = renderPage(doc, 'home');
    expect(motionRules(css)[0]).toBe('[data-node-id="a\\22 ]{}"] { animation: pb-anim-fade 400ms ease-out 100ms 1 both; }');
  });

  it('gives a timeline a node plays twice keyframes of their own for the second play, so a hover restarts neither', () => {
    const { css, warnings } = renderPage(animated([{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'fade', trigger: 'hover' }]), 'home');
    const first = 'pb-anim-fade 400ms ease-out 100ms 1 both';
    const second = 'pb-anim-fade_n2 400ms ease-out 100ms 1 both';
    expect(css).toContain('@keyframes pb-anim-fade {\n  0% { opacity: 0; }\n  100% { opacity: 1; }\n}\n@keyframes pb-anim-fade_n2 {\n  0% { opacity: 0; }');
    expect(motionRules(css)).toEqual([`[data-node-id="title"] { animation: ${first}; }`]);
    expect(motionRules(css, true)).toEqual([`[data-node-id="title"]:hover { animation: ${first}, ${second}; }`]);
    expect(warnings).toEqual([]);
    // Only where it is needed: another node playing it once uses the plain name.
    expect(count(renderPage(animated([{ timelineId: 'fade', trigger: 'load' }]), 'home').css, '_n2')).toBe(0);
    // Ids are encoded with `_<hex>_`, and `n` is not a hex digit, so no timeline id can produce the suffix.
    expect(keyframesName('fade_n2')).toBe('pb-anim-fade_5f_n2');
  });

  it('is deterministic', () => {
    const doc = animated([{ timelineId: 'fade', trigger: 'in-view' }, { timelineId: 'fade', trigger: 'hover' }]);
    expect(renderPage(doc, 'home')).toEqual(renderPage(structuredClone(doc), 'home'));
  });
});

describe('animations: documents and previews', () => {
  it('loads the in-view script only on pages that need it', () => {
    const options = { inViewScript: '/assets/in-view.0123456789ab.js' };
    const withInView = renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home', options);
    expect(withInView.html).toContain('<title>Home</title>\n<script src="/assets/in-view.0123456789ab.js"></script>\n<style>');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'load' }]), 'home', options).html).not.toContain('<script');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home').html).not.toContain('<script');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home', { inViewScript: 'javascript:alert(1)' }).html).not.toContain('<script');
  });

  it('ships a script that marks the page at once where it can watch, then watches once the page is parsed', () => {
    const marks = IN_VIEW_SCRIPT.indexOf("classList.add('pb-in-view-ready')");
    expect(IN_VIEW_SCRIPT.indexOf("if (!('IntersectionObserver' in window)) return;")).toBeLessThan(marks);
    expect(marks).toBeLessThan(IN_VIEW_SCRIPT.indexOf('new IntersectionObserver'));
    expect(IN_VIEW_SCRIPT).toContain("if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);");
    expect(IN_VIEW_SCRIPT).not.toMatch(/style|opacity|hidden/);
  });

  it('keeps animations off the printed page', () => {
    const { css } = renderPage(animated([{ timelineId: 'fade', trigger: 'in-view' }, { timelineId: 'fade', trigger: 'load' }]), 'home');
    const blocks = css.split('\n').filter((line) => line.startsWith('@media'));
    expect(blocks).toEqual([`${MOTION} {`]);
  });

  it('previews a timeline on a node, restarting under a new name for each play', () => {
    const doc = animated([]);
    const css = previewAnimationCss(doc, 'title', 'fade', 3);
    expect(css).toBe(
      '@keyframes pb-preview-3 {\n  0% { opacity: 0; }\n  100% { opacity: 1; }\n}\n' +
        'html [data-node-id="title"] { animation: pb-preview-3 400ms ease-out 100ms 1 both !important; }',
    );
    expect(previewAnimationCss(doc, 'title', 'missing', 1)).toBeNull();
    expect(previewAnimationCss(doc, 'title', 'fade', -1)).toBeNull();
  });
});
