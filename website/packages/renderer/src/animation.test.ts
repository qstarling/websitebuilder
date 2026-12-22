import { describe, expect, it } from 'vitest';
import type { Node, NodeAnimation, Timeline } from '@portfolio-blog/schema-ts';
import {
  MAX_RENDERED_NODES,
  MOTION_SCRIPT,
  animationWarnings,
  keyframeValueProblem,
  keyframesName,
  parseEasing,
  previewAnimationCss,
  renderHtmlDocument,
  renderPage,
  renderPageStill,
  playTargets,
  scrubAnimationCss,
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

/** The rules after `head`, up to `end`, one per line. */
function rulesAfter(css: string, head: string, end: string): string[] {
  const start = css.indexOf(head);
  if (start < 0) return [];
  const body = css.slice(start + head.length);
  return body.slice(0, body.indexOf(end)).split('\n').map((line) => line.trim());
}
const guard = (hover: boolean) => (hover ? `${MOTION} and (hover: hover)` : MOTION);
/** The rules inside the motion guard (`hover` false) or its hover-only twin (`hover` true), one per line. */
const motionRules = (css: string, hover = false) => rulesAfter(css, `${guard(hover)} {\n`, '\n}');
/** The rules inside `@supports <supports>` in the motion guard (or its hover-only twin), one per line. */
const supportsRules = (css: string, supports: string, hover = false) => rulesAfter(css, `${guard(hover)} {\n  @supports ${supports} {\n`, '\n  }');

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
    const { html, css, motionScript } = renderPage(animated([{ timelineId: 'fade', trigger: 'load' }]), 'home');
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { animation: pb-anim-fade 400ms ease-out 100ms 1 both; }']);
    expect(count(css, 'animation:')).toBe(1);
    expect(css.indexOf(MOTION)).toBeLessThan(css.indexOf('animation:'));
    expect(css).not.toContain('(hover: hover)');
    expect(html).not.toContain('data-pb-in-view');
    expect(motionScript).toBeUndefined();
  });

  it('plays a hover animation while hovered, keeping a load animation in the list', () => {
    const timelines: Timeline[] = [fade, { id: 'grow', type: 'scale', keyframes: [{ time: 0, properties: {} }] }];
    const { css } = renderPage(animated([{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'grow', trigger: 'hover', iterations: 2 }], timelines), 'home');
    // The load play is written as it is; the hover play is a slot, off until hovered.
    expect(motionRules(css)).toEqual(['[data-node-id="title"] { --pb-m1: none; animation: pb-anim-fade 400ms ease-out 100ms 1 both, var(--pb-m1); }']);
    // Only where a pointer really hovers: on a touch screen `:hover` sticks after a tap.
    expect(motionRules(css, true)).toEqual(['[data-node-id="title"]:hover { --pb-m1: pb-anim-grow 600ms ease 0ms 2 both; }']);
  });

  it('holds an in-view animation only once the script has marked the page, and marks the element for it', () => {
    const { html, css, motionScript } = renderPage(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home');
    expect(html).toContain('<h2 data-node-id="title" class="pb-node pb-heading" data-pb-in-view="">Hi</h2>');
    expect(motionScript).toBe(true);
    const shorthand = 'pb-anim-fade 400ms ease-out 100ms 1 both';
    // The element's own rule plays nothing, so without the script it is shown as it is.
    expect(motionRules(css)).toEqual([
      '[data-node-id="title"] { --pb-m0: none; animation: var(--pb-m0); }',
      `.pb-in-view-ready [data-node-id="title"] { --pb-m0: ${shorthand} paused; }`,
      `.pb-in-view-ready [data-node-id="title"].pb-in-view { --pb-m0: ${shorthand}; }`,
    ]);
  });

  it('gives each stateful play a slot that only its own state rules set, so states combine without a rule for each combination', () => {
    const timelines: Timeline[] = [fade, { id: 'spin', type: 'rotate', keyframes: [{ time: 0, properties: {} }] }, { id: 'up', type: 'slide', keyframes: [{ time: 0, properties: {} }] }];
    const { css } = renderPage(
      animated([{ timelineId: 'up', trigger: 'in-view' }, { timelineId: 'fade', trigger: 'load' }, { timelineId: 'spin', trigger: 'hover' }], timelines),
      'home',
    );
    const up = 'pb-anim-up 600ms ease 0ms 1 both';
    const load = 'pb-anim-fade 400ms ease-out 100ms 1 both';
    const spin = 'pb-anim-spin 600ms ease 0ms 1 both';
    const sel = '[data-node-id="title"]';
    // The base rule resets every slot, which also overrides values inherited from an animated ancestor, and the
    // list never changes: a hover during the in-view play sets slot 2 only, so neither the load play (slot 1) nor the
    // in-view play (slot 0) restarts.
    expect(motionRules(css)).toEqual([
      `${sel} { --pb-m0: none; --pb-m2: none; animation: var(--pb-m0), ${load}, var(--pb-m2); }`,
      `.pb-in-view-ready ${sel} { --pb-m0: ${up} paused; }`,
      `.pb-in-view-ready ${sel}.pb-in-view { --pb-m0: ${up}; }`,
    ]);
    expect(motionRules(css, true)).toEqual([`${sel}:hover { --pb-m2: ${spin}; }`]);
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
    expect(motionRules(css)).toHaveLength(2);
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
    expect(count(css, '[data-node-id="card"] {')).toBe(2);
    expect(warnings).toEqual([]);
  });

  it('skips an animation naming a missing timeline, or malformed, with a warning', () => {
    const doc = makeDoc(
      [node('title', 'heading', 'home', { animations: [{ timelineId: 'gone', trigger: 'load' }, { timelineId: '__proto__', trigger: 'hover' }, { timelineId: 'fade', trigger: 'press' } as unknown as NodeAnimation] })],
      { animations: { fade } },
    );
    const { css, warnings } = renderPage(doc, 'home');
    expect(css).not.toContain('animation');
    expect(warnings).toEqual([
      { code: 'missing-timeline', message: 'Animation references missing timeline "gone"; it was skipped.', nodeId: 'title' },
      { code: 'missing-timeline', message: 'Animation references missing timeline "__proto__"; it was skipped.', nodeId: 'title' },
      { code: 'invalid-animation', message: 'An animation needs a timelineId and a trigger (load, hover, in-view, focus, click or scroll); it was skipped.', nodeId: 'title' },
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
    expect(motionRules(css)).toEqual([`[data-node-id="title"] { --pb-m1: none; animation: ${first}, var(--pb-m1); }`]);
    expect(motionRules(css, true)).toEqual([`[data-node-id="title"]:hover { --pb-m1: ${second}; }`]);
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
  it('loads the motion script only on pages that need it', () => {
    const options = { motionScript: '/assets/motion.0123456789ab.js' };
    const withInView = renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home', options);
    expect(withInView.html).toContain('<title>Home</title>\n<script src="/assets/motion.0123456789ab.js"></script>\n<style>');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'load' }]), 'home', options).html).not.toContain('<script');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home').html).not.toContain('<script');
    expect(renderHtmlDocument(animated([{ timelineId: 'fade', trigger: 'in-view' }]), 'home', { motionScript: 'javascript:alert(1)' }).html).not.toContain('<script');
  });

  it('ships a script that marks the page at once where it can watch, then watches once the page is parsed', () => {
    const marks = MOTION_SCRIPT.indexOf("classList.add('pb-in-view-ready')");
    expect(MOTION_SCRIPT.indexOf("if ('IntersectionObserver' in window) {")).toBeLessThan(marks);
    expect(marks).toBeLessThan(MOTION_SCRIPT.indexOf('new IntersectionObserver'));
    expect(MOTION_SCRIPT).toContain("if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);");
    expect(MOTION_SCRIPT).not.toMatch(/style|opacity|hidden|eval|innerHTML|Function\(/);
  });

  it('toggles click buttons with one listener that works without IntersectionObserver, in a small file', () => {
    expect(MOTION_SCRIPT.indexOf("document.addEventListener('click'")).toBeLessThan(MOTION_SCRIPT.indexOf("'IntersectionObserver' in window"));
    expect(MOTION_SCRIPT).toContain("b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');");
    expect(MOTION_SCRIPT.indexOf('function watch() {\n    toggles();')).toBeGreaterThan(0);
    expect(new TextEncoder().encode(MOTION_SCRIPT).length).toBeLessThanOrEqual(1500);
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
    // A scroll play has no length of its own, so the editor previews it for a set one.
    expect(previewAnimationCss(doc, 'title', 'fade', 4, 1000)).toContain('animation: pb-preview-4 1000ms ease-out 100ms 1 both !important;');
    expect(previewAnimationCss(doc, 'title', 'missing', 1)).toBeNull();
    expect(previewAnimationCss(doc, 'title', 'fade', -1)).toBeNull();
  });
});

const HAS = 'selector(:has(a))';
const SCROLL = '((animation-timeline: view()) and (animation-range: entry 0% entry 100%))';
const NO_SCROLL = `not ${SCROLL}`;
const sel = (id: string) => `[data-node-id="${id}"]`;
/** `fade` (400ms ease-out) played once, starting after `delay` ms. */
const fadeAt = (delay: number, name = 'pb-anim-fade') => `${name} 400ms ease-out ${delay}ms 1 both`;

/** A list of three texts (`a`, `b`, `c`), a button `menu`, and a heading `title`, with `plays` on the nodes they name. */
function motionDoc(plays: Record<string, NodeAnimation[]>, extra: Node[] = []) {
  const nodes = [
    node('list', 'container', 'home', { order: 0 }),
    node('a', 'text', 'list', { order: 0 }),
    node('b', 'text', 'list', { order: 1 }),
    node('c', 'text', 'list', { order: 2 }),
    node('menu', 'button', 'home', { order: 1, properties: { label: 'Menu' } }),
    node('title', 'heading', 'home', { order: 2, properties: { text: 'Hi' } }),
    ...extra,
  ].map((each) => (plays[each.id] ? { ...each, animations: plays[each.id] } : each));
  return makeDoc(nodes, { animations: { fade } });
}
const play = (trigger: NodeAnimation['trigger'], more: Partial<NodeAnimation> = {}): NodeAnimation => ({ timelineId: 'fade', trigger, ...more });
const renderMotion = (...args: Parameters<typeof motionDoc>) => renderPage(motionDoc(...args), 'home');

describe('animations: stagger and delay', () => {
  const staggered = (from?: 'first' | 'last' | 'center', step = 80) =>
    motionRules(renderMotion({ list: [play('load', { stagger: { step, ...(from ? { from } : {}) } })] }).css);
  const delays = (rules: string[]) => rules.map((rule) => /(\d+)ms 1/.exec(rule)![1]);

  it('plays a stagger on each child, step by step from the first, the last or the center', () => {
    expect(staggered()).toEqual([`${sel('a')} { animation: ${fadeAt(100)}; }`, `${sel('b')} { animation: ${fadeAt(180)}; }`, `${sel('c')} { animation: ${fadeAt(260)}; }`]);
    expect(delays(staggered('last'))).toEqual(['260', '180', '100']);
    expect(delays(staggered('center'))).toEqual(['180', '100', '180']);
    // Offsets are rounded to the ms: 0.5 · 15 = 7.5 for the outer two of a stagger over three from the center.
    expect(delays(staggered('center', 15))).toEqual(['115', '100', '115']);
  });

  it('adds a play delay to the timeline delay, within the limit', () => {
    const { css } = renderMotion({ title: [play('load', { delay: 250 })], a: [play('load', { delay: 600_000 })], b: [play('load', { delay: -600_000 })] });
    expect(css).toContain(`${sel('title')} { animation: ${fadeAt(350)}; }`);
    expect(css).toContain(`${sel('a')} { animation: ${fadeAt(600000)}; }`);
    expect(css).toContain(`${sel('b')} { animation: ${fadeAt(-599900)}; }`);
    const clamped = renderMotion({ list: [play('load', { delay: 599_950, stagger: { step: 80 } })] });
    expect(clamped.css).toContain(`${sel('c')} { animation: ${fadeAt(600000)}; }`);
    const bad = renderMotion({ title: [play('load', { delay: 'soon' as never })] });
    expect(bad.css).toContain(`${sel('title')} { animation: ${fadeAt(100)}; }`);
    expect(codes(bad.warnings)).toEqual(['invalid-animation']);
  });

  it('skips a stagger with a bad step, or on a leaf, a component instance or a node without children, with a warning', () => {
    const doc = motionDoc(
      { title: [play('load', { stagger: { step: 10 } })], empty: [play('load', { stagger: { step: 10 } })], instance: [play('load', { stagger: { step: 10 } })], list: [play('load', { stagger: { step: -1 } }), play('load', { stagger: { step: 1, from: 'middle' as never } })] },
      [node('empty', 'frame', 'home', { order: 3 }), node('card', 'container', null), node('inside', 'text', 'card'), node('instance', 'component', 'home', { order: 4, properties: { component: 'card' } })],
    );
    const { css, warnings } = renderPage(doc, 'home');
    expect(css).not.toContain('animation');
    expect(warnings.map((warning) => warning.nodeId)).toEqual(['list', 'list', 'title', 'empty', 'instance']);
    expect(codes(warnings)).toEqual(Array(5).fill('invalid-animation'));
  });

  it('puts the plays a staggering parent gives a child before the child\'s own, naming repeats across both', () => {
    const doc = motionDoc({ list: [play('in-view', { stagger: { step: 80 } })], a: [play('hover'), play('load')] });
    const { css, html } = renderPage(doc, 'home');
    expect(motionRules(css)).toContain(`${sel('a')} { --pb-m0: none; --pb-m1: none; animation: var(--pb-m0), var(--pb-m1), ${fadeAt(100, 'pb-anim-fade_n3')}; }`);
    expect(motionRules(css, true)).toEqual([`${sel('a')}:hover { --pb-m1: ${fadeAt(100, 'pb-anim-fade_n2')}; }`]);
    // One observer starts the whole sequence: the parent is marked, the children are not.
    expect(html).toContain('<div data-node-id="list" class="pb-node pb-container" data-pb-in-view="">');
    expect(count(html, 'data-pb-in-view')).toBe(1);
    expect(motionRules(css)).toContain(`.pb-in-view-ready ${sel('list')}.pb-in-view ${sel('b')} { --pb-m0: ${fadeAt(180)}; }`);
    expect(motionRules(css)).toContain(`.pb-in-view-ready ${sel('b')} { --pb-m0: ${fadeAt(180)} paused; }`);
  });
});

describe('animations: sources', () => {
  it('uses a descendant selector for an ancestor source, and :has() under @supports for any other, hold rule included', () => {
    const doc = motionDoc({ a: [play('hover', { triggerNodeId: 'list' }), play('in-view', { triggerNodeId: 'title' })] });
    const { css, html } = renderPage(doc, 'home');
    expect(motionRules(css, true)).toEqual([`${sel('list')}:hover ${sel('a')} { --pb-m0: ${fadeAt(100)}; }`]);
    expect(supportsRules(css, HAS)).toEqual([
      `.pb-in-view-ready ${sel('a')} { --pb-m1: ${fadeAt(100, 'pb-anim-fade_n2')} paused; }`,
      `.pb-in-view-ready:has(${sel('title')}.pb-in-view) ${sel('a')} { --pb-m1: ${fadeAt(100, 'pb-anim-fade_n2')}; }`,
    ]);
    expect(html).toContain('<h2 data-node-id="title" class="pb-node pb-heading" data-pb-in-view="">');
    expect(html).not.toContain('<p data-node-id="a" class="pb-node pb-text" data-pb-in-view');
    const hover = renderMotion({ a: [play('hover', { triggerNodeId: 'menu' })] }).css;
    expect(supportsRules(hover, HAS, true)).toEqual([`:root:has(${sel('menu')}:hover) ${sel('a')} { --pb-m0: ${fadeAt(100)}; }`]);
  });

  it('plays focus plays while the source or something in it has focus', () => {
    const { css } = renderMotion({ list: [play('focus')], a: [play('focus', { triggerNodeId: 'list' })], title: [play('focus', { triggerNodeId: 'menu' })] });
    expect(motionRules(css)).toContain(`${sel('list')}:focus-within { --pb-m0: ${fadeAt(100)}; }`);
    expect(motionRules(css)).toContain(`${sel('list')}:focus-within ${sel('a')} { --pb-m0: ${fadeAt(100)}; }`);
    expect(supportsRules(css, HAS)).toEqual([`:root:has(${sel('menu')}:focus-within) ${sel('title')} { --pb-m0: ${fadeAt(100)}; }`]);
  });

  it('skips a play started by a missing node, and escapes a source id inside :has()', () => {
    const missing = renderMotion({ title: [play('hover', { triggerNodeId: 'gone' })] });
    expect(missing.css).not.toContain('animation');
    expect(missing.warnings).toEqual([{ code: 'invalid-animation', message: 'An animation is started by node "gone", which does not exist; it was skipped.', nodeId: 'title' }]);
    const notList = renderMotion({ title: 'fade' as never });
    expect(notList.warnings).toEqual([{ code: 'invalid-animation', message: 'animations must be a list of { timelineId, trigger } entries.', nodeId: 'title' }]);
    const odd = 'x"]\\{';
    const { css } = renderMotion({ title: [play('hover', { triggerNodeId: odd })] }, [node(odd, 'text', 'home', { order: 5 })]);
    expect(supportsRules(css, HAS, true)).toEqual([`:root:has([data-node-id="x\\22 ]\\5c {"]:hover) ${sel('title')} { --pb-m0: ${fadeAt(100)}; }`]);
  });

  it('skips a play started by a node the page does not render: one on another page, or without a parent', () => {
    const doc = motionDoc(
      { title: [play('in-view', { triggerNodeId: 'elsewhere' })], a: [play('click', { triggerNodeId: 'loose' })], b: [play('hover', { triggerNodeId: 'list' })] },
      [node('elsewhere', 'text', 'other'), node('loose', 'button', null, { properties: { label: 'Loose' } })],
    );
    doc.pages.other = { id: 'other', route: '/other', title: 'Other' };
    const { css, html, warnings, motionScript } = renderPage(doc, 'home');
    expect(warnings.map((warning) => [warning.nodeId, warning.message])).toEqual([
      ['a', 'An animation is started by node "loose", which is not on this page; it was skipped.'],
      ['title', 'An animation is started by node "elsewhere", which is not on this page; it was skipped.'],
    ]);
    expect(html).not.toContain('data-pb-in-view');
    expect(html).not.toContain('data-pb-toggle');
    expect(motionScript).toBeUndefined();
    expect(motionRules(css, true)).toEqual([`${sel('list')}:hover ${sel('b')} { --pb-m0: ${fadeAt(100)}; }`]);
  });

  it('skips a play started by a node past the render limit', () => {
    const filler = Array.from({ length: MAX_RENDERED_NODES }, (_, i) => node(`n${i}`, 'text', 'home', { order: 10 + i }));
    const doc = motionDoc({ title: [play('in-view', { triggerNodeId: `n${MAX_RENDERED_NODES - 1}` })] }, filler);
    const { warnings, html } = renderPage(doc, 'home');
    expect(warnings.map((warning) => warning.message)).toContain(`An animation is started by node "n${MAX_RENDERED_NODES - 1}", which is not on this page; it was skipped.`);
    expect(html).not.toContain('data-pb-in-view');
  });
});

describe('animations: click', () => {
  it('plays forward while the button is pressed and a reversed copy once released, and marks the button', () => {
    const { css, html, motionScript } = renderMotion({ title: [play('click', { triggerNodeId: 'menu' })], menu: [play('click', { iterations: 'infinite' })] });
    expect(html).toContain('<button data-node-id="menu" class="pb-node pb-button" data-pb-toggle="" type="button">Menu</button>');
    expect(motionScript).toBe(true);
    expect(motionRules(css)).toEqual([
      `${sel('menu')} { --pb-m0: none; animation: var(--pb-m0); }`,
      `${sel('menu')}[aria-pressed="true"] { --pb-m0: pb-anim-fade 400ms ease-out 100ms infinite both; }`,
      `${sel('title')} { --pb-m0: none; animation: var(--pb-m0); }`,
    ]);
    expect(supportsRules(css, HAS)).toEqual([
      `:root:has(${sel('menu')}[aria-pressed="true"]) ${sel('title')} { --pb-m0: ${fadeAt(100)}; }`,
      `:root:has(${sel('menu')}[data-pb-toggled][aria-pressed="false"]) ${sel('title')} { --pb-m0: pb-anim-fade_r 400ms ease-out 100ms 1 reverse both; }`,
    ]);
    // The reversed copy is written once, only for a finite play: an infinite one just stops.
    expect(count(css, '@keyframes pb-anim-fade_r {')).toBe(1);
    expect(keyframesName('fade_r')).toBe('pb-anim-fade_5f_r');
  });

  it('skips a click started by a button with a link, a button inside a link block, or a heading', () => {
    const doc = motionDoc(
      { a: [play('click', { triggerNodeId: 'away' })], b: [play('click', { triggerNodeId: 'inner' })], title: [play('click')] },
      [node('away', 'button', 'home', { order: 3, properties: { label: 'Away', href: '/x' } }), node('card', 'interactive', 'home', { order: 4, properties: { kind: 'link', href: '/card' } }), node('inner', 'button', 'card', { properties: { label: 'Inner' } })],
    );
    const { css, html, warnings, motionScript } = renderPage(doc, 'home');
    expect(css).not.toContain('animation');
    expect(html).not.toContain('data-pb-toggle');
    expect(motionScript).toBeUndefined();
    expect(warnings.map((warning) => warning.message)).toEqual([
      'A click animation must be started by a button without a link, and "away" is a link; it was skipped.',
      'A click animation must be started by a button without a link, and "inner" is inside a link block; it was skipped.',
      'A click animation must be started by a button without a link, and "title" is not a button; it was skipped.',
    ]);
  });
});

describe('animations: scroll', () => {
  const scroll = (link: object, more: Partial<NodeAnimation> = {}) => play('scroll', { scroll: link as NodeAnimation['scroll'], ...more });

  it('links scroll plays to the view or the page where supported, with lists lined up with the slots', () => {
    const doc = motionDoc({ title: [play('load'), scroll({ source: 'view', range: 'entry', start: 10, end: 90 }), play('hover'), scroll({ source: 'page' })], a: [scroll({ source: 'page', start: 20 })] });
    const { css } = renderPage(doc, 'home');
    expect(motionRules(css)).toContain(`${sel('title')} { --pb-m1: none; --pb-m2: none; --pb-m3: none; animation: ${fadeAt(100)}, var(--pb-m1), var(--pb-m2), var(--pb-m3); }`);
    expect(supportsRules(css, SCROLL)).toEqual([
      `${sel('a')} { --pb-m0: pb-anim-fade 400ms ease-out 0ms 1 both; animation-timeline: scroll(root block); animation-range: 20% 100%; }`,
      `${sel('title')} { --pb-m1: pb-anim-fade_n2 400ms ease-out 0ms 1 both; --pb-m3: pb-anim-fade_n4 400ms ease-out 0ms 1 both; `
        + 'animation-timeline: auto, view(), auto, scroll(root block); animation-range: normal, entry 10% entry 90%, normal, normal; }',
    ]);
  });

  it('plays a view entry once in view where scroll links are unsupported, and leaves other scroll plays still', () => {
    const entry = renderMotion({ title: [scroll({ source: 'view', range: 'entry' })] });
    expect(entry.html).toContain('<h2 data-node-id="title" class="pb-node pb-heading" data-pb-in-view="">');
    expect(entry.motionScript).toBe(true);
    expect(supportsRules(entry.css, NO_SCROLL)).toEqual([
      `.pb-in-view-ready ${sel('title')} { --pb-m0: ${fadeAt(100)} paused; }`,
      `.pb-in-view-ready ${sel('title')}.pb-in-view { --pb-m0: ${fadeAt(100)}; }`,
    ]);
    const cover = renderMotion({ title: [scroll({ source: 'view' })] });
    expect(supportsRules(cover.css, SCROLL)).toEqual([`${sel('title')} { --pb-m0: pb-anim-fade 400ms ease-out 0ms 1 both; animation-timeline: view(); animation-range: cover 0% cover 100%; }`]);
    expect(cover.css).not.toContain(NO_SCROLL);
    expect(cover.html).not.toContain('data-pb-in-view');
    expect(cover.motionScript).toBeUndefined();
  });

  it('uses 0 and 100 for a start not before the end, ignores timing a scroll play cannot have, and skips one without a link', () => {
    const { css, warnings } = renderMotion({ title: [scroll({ source: 'view', start: 60, end: 40 }, { iterations: 3, delay: 50 })], a: [play('scroll')], b: [scroll({ source: 'view', start: 'x' })] });
    expect(supportsRules(css, SCROLL)).toContain(`${sel('title')} { --pb-m0: pb-anim-fade 400ms ease-out 0ms 1 both; animation-timeline: view(); animation-range: cover 0% cover 100%; }`);
    expect(warnings.map((warning) => [warning.nodeId, warning.message])).toEqual([
      ['a', 'A scroll animation needs a scroll link from the view or the page; it was skipped.'],
      ['b', "A scroll link's start must be less than its end, both from 0 to 100; 0 and 100 were used."],
      ['title', 'A scroll animation follows scrolling, so its iterations, delay, triggerNodeId and stagger were ignored.'],
      ['title', "A scroll link's start must be less than its end, both from 0 to 100; 0 and 100 were used."],
    ]);
  });
});

describe('animations: every trigger together', () => {
  const doc = () => motionDoc({
    list: [play('in-view', { stagger: { step: 80, from: 'center' } }), play('focus')],
    title: [play('click', { triggerNodeId: 'menu' }), play('hover', { triggerNodeId: 'list' }), play('scroll', { scroll: { source: 'view', range: 'entry' } })],
    menu: [play('load')],
  });

  it('keeps every rule on screens without reduced motion, and is deterministic', () => {
    const { css } = renderPage(doc(), 'home');
    const outside = css.slice(css.indexOf('@media')).split('\n').filter((line) => !line.startsWith(' ') && line !== '}');
    expect(new Set(outside)).toEqual(new Set([`${MOTION} {`, `${MOTION} and (hover: hover) {`]));
    expect(css).not.toMatch(/print/);
    expect(renderPage(doc(), 'home')).toEqual(renderPage(structuredClone(doc()), 'home'));
  });

  it('renders still without motion CSS, marks or warnings, and otherwise the same', () => {
    const moving = renderPage(doc(), 'home');
    const still = renderPageStill(doc(), 'home');
    expect(still.css).not.toMatch(/@keyframes|animation|--pb-m/);
    expect(still.html).not.toMatch(/data-pb-in-view|data-pb-toggle/);
    expect(still.html).toBe(moving.html.replace(/ data-pb-(in-view|toggle)=""/g, ''));
    expect(still.css).toBe(moving.css.slice(0, moving.css.indexOf('\n@keyframes')));
    expect(still.motionScript).toBeUndefined();
    const broken = motionDoc({ title: [play('hover', { triggerNodeId: 'gone' })] });
    expect(renderPageStill(broken, 'home').warnings).toEqual([]);
  });

  it('gives an editor the warnings renderPage gives about one node\'s animations', () => {
    const broken = motionDoc({ title: [play('hover', { triggerNodeId: 'gone' }), { timelineId: 'nope', trigger: 'load' }], a: [play('click')] });
    const all = renderPage(broken, 'home').warnings;
    expect(animationWarnings(broken, 'home', 'title')).toEqual(all.filter((warning) => warning.nodeId === 'title'));
    expect(animationWarnings(broken, 'home', 'title')).toHaveLength(2);
    expect(animationWarnings(broken, 'home', 'a')).toHaveLength(1);
    expect(animationWarnings(broken, 'home', 'b')).toEqual([]);
    expect(animationWarnings(broken, 'nowhere', 'title')).toEqual([]);
    // A page whose id is also a detached leaf's is still the page.
    broken.nodes.home = node('home', 'text', null, { properties: { text: 'Same id' } });
    expect(animationWarnings(broken, 'home', 'title')).toHaveLength(2);
  });
});

describe('animations: inside components', () => {
  /** A component `card` (a button `go` and a text `body`) shown by two instances, with `plays` on the nodes they name. */
  function cardDoc(plays: Record<string, NodeAnimation[]>) {
    return motionDoc(plays, [
      node('card', 'container', null),
      node('go', 'button', 'card', { order: 0, properties: { label: 'Go' } }),
      node('body', 'text', 'card', { order: 1, properties: { text: 'Hi' } }),
      node('one', 'component', 'home', { order: 3, properties: { component: 'card' } }),
      node('two', 'component', 'home', { order: 4, properties: { component: 'card' } }),
    ]);
  }

  it('looks for a source in the same component inside that copy of it only, so each instance plays its own', () => {
    const { css, html } = renderPage(cardDoc({ body: [play('click', { triggerNodeId: 'go' }), play('in-view', { triggerNodeId: 'go' })], card: [play('hover', { triggerNodeId: 'go' })] }), 'home');
    expect(supportsRules(css, HAS)).toEqual([
      `${sel('card')}:has(${sel('go')}[aria-pressed="true"]) ${sel('body')} { --pb-m0: ${fadeAt(100)}; }`,
      `${sel('card')}:has(${sel('go')}[data-pb-toggled][aria-pressed="false"]) ${sel('body')} { --pb-m0: pb-anim-fade_r 400ms ease-out 100ms 1 reverse both; }`,
      `.pb-in-view-ready ${sel('body')} { --pb-m1: ${fadeAt(100, 'pb-anim-fade_n2')} paused; }`,
      `.pb-in-view-ready ${sel('card')}:has(${sel('go')}.pb-in-view) ${sel('body')} { --pb-m1: ${fadeAt(100, 'pb-anim-fade_n2')}; }`,
    ]);
    // The component's root is the target itself: the state is looked for inside it.
    expect(supportsRules(css, HAS, true)).toEqual([`${sel('card')}:has(${sel('go')}:hover) { --pb-m0: ${fadeAt(100)}; }`]);
    expect(count(html, 'data-pb-toggle=""')).toBe(2);
  });

  it('keeps :root for a source and a target that are not in the same component', () => {
    const { css } = renderPage(cardDoc({ title: [play('click', { triggerNodeId: 'go' })], body: [play('hover', { triggerNodeId: 'menu' })] }), 'home');
    expect(supportsRules(css, HAS)[0]).toBe(`:root:has(${sel('go')}[aria-pressed="true"]) ${sel('title')} { --pb-m0: ${fadeAt(100)}; }`);
    expect(supportsRules(css, HAS, true)).toEqual([`:root:has(${sel('menu')}:hover) ${sel('body')} { --pb-m0: ${fadeAt(100)}; }`]);
  });

  it('warns when a node in a component is started from another component, whose every copy starts every copy of it', () => {
    const doc = cardDoc({ title: [play('click', { triggerNodeId: 'go' })], body: [play('hover', { triggerNodeId: 'ping' }), play('focus', { triggerNodeId: 'menu' })] });
    doc.nodes.badge = node('badge', 'container', null);
    doc.nodes.ping = node('ping', 'button', 'badge', { order: 0, properties: { label: 'Ping' } });
    doc.nodes.three = node('three', 'component', 'home', { order: 5, properties: { component: 'badge' } });
    const { warnings } = renderPage(doc, 'home');
    expect(warnings.filter((warning) => warning.code === 'invalid-animation')).toEqual([
      { code: 'invalid-animation', message: 'An animation is started by "ping" in another component, so every copy of it starts every copy of this one.', nodeId: 'body' },
    ]);
  });

  it('gives the component editor the warnings about a node inside a component', () => {
    const doc = cardDoc({ body: [play('click', { triggerNodeId: 'body' }), { timelineId: 'nope', trigger: 'load' }], go: [play('hover', { triggerNodeId: 'menu' })] });
    expect(animationWarnings(doc, 'card', 'body').map((warning) => warning.message)).toEqual([
      'A click animation must be started by a button without a link, and "body" is not a button; it was skipped.',
      'Animation references missing timeline "nope"; it was skipped.',
    ]);
    // A source on a page is fine: a page showing the component can start it.
    expect(animationWarnings(doc, 'card', 'go')).toEqual([]);
    expect(animationWarnings(doc, 'card', 'body')).toEqual(renderPage(doc, 'home').warnings.filter((warning) => warning.nodeId === 'body'));
    expect(animationWarnings(doc, 'go', 'body')).toEqual([]);
  });
});

describe('animations: scrubbing', () => {
  const at = (time: number) => ({ time });

  it('shows each play paused at the moment: its start less the time, including the play delay', () => {
    const doc = motionDoc({ title: [play('load', { delay: 50 }), play('hover', { iterations: 'infinite' })] });
    const plays = [{ nodeId: 'title', index: 0 }, { nodeId: 'title', index: 1 }];
    expect(scrubAnimationCss(doc, plays, at(0))).toBe(
      '@keyframes pb-anim-fade {\n  0% { opacity: 0; }\n  100% { opacity: 1; }\n}\n'
        + `html ${sel('title')} { animation: ${fadeAt(150)} paused, pb-anim-fade 400ms ease-out 100ms infinite both paused !important; }`,
    );
    expect(scrubAnimationCss(doc, plays.slice(0, 1), at(350))).toContain(`animation: ${fadeAt(-200)} paused !important;`);
  });

  it('gives each child of a stagger its own offset', () => {
    const doc = motionDoc({ list: [play('in-view', { stagger: { step: 80, from: 'last' } })] });
    const css = scrubAnimationCss(doc, [{ nodeId: 'list', index: 0 }], at(100));
    expect(css.split('\n').slice(4)).toEqual([
      `html ${sel('a')} { animation: ${fadeAt(160)} paused !important; }`,
      `html ${sel('b')} { animation: ${fadeAt(80)} paused !important; }`,
      `html ${sel('c')} { animation: ${fadeAt(0)} paused !important; }`,
    ]);
    expect(playTargets(motionDoc({}), 'list', { step: 80, from: 'center' })).toEqual([['a', 80], ['b', 0], ['c', 80]]);
    expect(playTargets(motionDoc({}), 'list', undefined)).toEqual([['list', 0]]);
    const bad = motionDoc({ list: [play('in-view', { stagger: { step: -1 } })] });
    expect(scrubAnimationCss(bad, [{ nodeId: 'list', index: 0 }], at(0))).not.toContain('html');
  });

  it('maps a scroll cue\'s progress onto a second-long play, and leaves out plays that are missing or do nothing', () => {
    const doc = motionDoc({ title: [play('scroll', { scroll: { source: 'page' } }), { timelineId: 'nope', trigger: 'load' }] });
    doc.animations.empty = { id: 'empty', type: 'custom', keyframes: [] as never };
    doc.nodes.a = { ...doc.nodes.a!, animations: [{ timelineId: 'empty', trigger: 'load' }] };
    const plays = [{ nodeId: 'title', index: 0 }, { nodeId: 'title', index: 1 }, { nodeId: 'title', index: 7 }, { nodeId: 'gone', index: 0 }, { nodeId: 'a', index: 0 }];
    expect(scrubAnimationCss(doc, plays, { progress: 40 }).split('\n').at(-1)).toBe(`html ${sel('title')} { animation: pb-anim-fade 1000ms ease-out -400ms 1 both paused !important; }`);
    expect(scrubAnimationCss(doc, [], at(0))).toBe('');
  });

  it('runs a scroll play only over its link\'s start to end, for the view and the page, and over all of it when they are not valid', () => {
    const last = (link: { source: 'view' | 'page'; start: number; end: number }, progress: number) =>
      scrubAnimationCss(motionDoc({ title: [play('scroll', { scroll: link })] }), [{ nodeId: 'title', index: 0 }], { progress }).split('\n').at(-1);
    const shown = (duration: number, delay: number) => `html ${sel('title')} { animation: pb-anim-fade ${duration}ms ease-out ${delay}ms 1 both paused !important; }`;
    // 20 % to 70 %: 500 ms from 200 ms. At 45 % the play is half through, before 20 % it shows its first frame.
    expect(last({ source: 'view', start: 20, end: 70 }, 45)).toBe(shown(500, -250));
    expect(last({ source: 'page', start: 20, end: 70 }, 10)).toBe(shown(500, 100));
    expect(last({ source: 'page', start: 80, end: 20 }, 40)).toBe(shown(1000, -400));
  });
});
