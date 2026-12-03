import { describe, expect, it } from 'vitest';
import { keyframeValueProblem } from './animation.js';
import { PROPERTIES_WITH_GRAMMAR, cssValueProblem } from './css-values.js';
import { buildTokenIndex, resolveDeclaration } from './css.js';
import { renderPage } from './render.js';
import { makeDoc, node, tokens } from './test/fixtures.js';

const valid = (property: string, values: string[]) =>
  it.each(values)(`${property}: accepts %j`, (value) => expect(cssValueProblem(property, value)).toBeNull());
const invalid = (property: string, values: string[]) =>
  it.each(values)(`${property}: refuses %j`, (value) => expect(cssValueProblem(property, value)).toMatch(new RegExp(`not a valid ${property}`)));

describe('cssValueProblem: numbers', () => {
  // Out of range is valid CSS: it is clamped when computed, and a keyframe may overshoot.
  valid('opacity', ['0', '1', '0.5', '.25', '50%', '0%', '100%', 'calc(1 - 0.25)', 'inherit', '1.5', '150%', '-0.1']);
  invalid('opacity', ['red', '10px', '0.5 0.5', 'calc(red)', 'auto']);
  valid('fill-opacity', ['2']);
  valid('z-index', ['3', '-1', 'auto', '0', 'calc(infinity)']);
  invalid('z-index', ['1.5', 'top', '2px']);
  valid('order', ['2', '-1']);
  invalid('order', ['0.5']);
  valid('flex-grow', ['1', '0.5']);
  invalid('flex-grow', ['-1', 'auto']);
  valid('flex', ['1', 'none', 'auto', '1 1 200px', '2 0', '1 auto', '30%']);
  invalid('flex', ['red', '1 1 1 1', '-1']);
  valid('aspect-ratio', ['16 / 9', '1', 'auto', 'auto 4 / 3']);
  invalid('aspect-ratio', ['16:9', 'wide', '/ 9']);
  valid('font-weight', ['700', 'bold', 'normal', '350', 'lighter']);
  invalid('font-weight', ['heavy', '0', '1200', '700px']);
  valid('line-height', ['1.5', 'normal', '24px', '150%']);
  invalid('line-height', ['-1', 'tall']);
});

describe('cssValueProblem: lengths', () => {
  valid('width', ['100%', '320px', 'auto', '0', 'min-content', 'fit-content(20rem)', 'calc(100% - 16px)', 'min(100%, 40rem)', '50dvw', 'clamp(1rem, 2vw + 1rem, 3rem)',
    'calc(10px*2)', 'calc(2*10px)', 'round(50%, 1px)', 'round(up, 50%, 1px)', 'calc(1px + sign(1px) * 2px)',
    'calc(100% - mod(10px, 3px))', 'calc(pow(2, 3) * 1px)', 'calc(sqrt(4) * hypot(3px, 4px))', '-webkit-fill-available', '-moz-available']);
  invalid('width', ['16', 'wide', '-10px', '10 px', 'red', '10px 20px', 'calc(red)', '(10px)']);
  valid('max-width', ['none', '72rem']);
  invalid('max-width', ['auto']);
  valid('top', ['0', '-8px', 'auto', '50%']);
  valid('margin', ['0', '8px 16px', 'auto', '0 auto', '1px 2px 3px 4px', '-4px']);
  invalid('margin', ['1px 2px 3px 4px 5px', 'big', '1px,2px']);
  valid('padding', ['0', '8px 16px', '1em 2em 3em 4em']);
  invalid('padding', ['-8px', 'auto', '1px 2px 3px 4px 5px']);
  valid('padding-inline', ['1rem 2rem']);
  invalid('padding-inline', ['1rem 2rem 3rem']);
  valid('gap', ['12px', '12px 0', 'normal', '5%']);
  invalid('gap', ['12px auto 0', '-1px']);
  valid('font-size', ['16px', '1.5rem', 'large', '120%', 'clamp(1rem, 4vw, 2rem)']);
  invalid('font-size', ['16', 'huge', '-2px']);
  valid('letter-spacing', ['0.05em', 'normal', '-1px']);
  invalid('letter-spacing', ['wide']);
  valid('border-radius', ['calc(infinity * 1px)', '8px', '50%', '8px 0', '10px 20px / 5px', '1px 2px 3px 4px / 4px 3px 2px 1px']);
  invalid('border-radius', ['-1px', 'round', '1px / 2px / 3px', '1px 2px 3px 4px 5px']);
  valid('border-top-left-radius', ['4px', '4px 8px']);
  valid('border-width', ['1px', 'thin', '1px 2px 0 thick']);
  invalid('border-width', ['-1px', 'solid']);
  valid('border', ['1px solid #ccc', 'none', 'solid', '2px dashed', 'red 1px solid', 'thick double rgb(0 0 0)']);
  invalid('border', ['1px 2px solid', 'solid solid', '1px solid red blue', 'fancy']);
  valid('outline', ['2px solid #333', 'auto', 'none']);
});

describe('cssValueProblem: colours', () => {
  valid('color', ['#fff', '#FFFFFF', '#ffff', '#11223344', 'red', 'RebeccaPurple', 'transparent', 'currentColor', 'rgb(0 0 0)', 'rgba(0, 0, 0, 0.5)', 'rgb(0 0 0 / 50%)', 'hsl(210deg 50% 40%)', 'oklch(70% 0.1 200)', 'color-mix(in srgb, red 40%, blue)', 'light-dark(#fff, #000)', 'rgb(from red r g b / 50%)', 'rgb(calc(255 / 2) 0 0)', 'oklch(from red l c calc(h + 180))']);
  invalid('color', ['primary', '12px', '#ff', '#gggggg', 'rgb()', 'rgb(0 0 0) red', 'rgb(0, , 0)', 'notacolor(1 2 3)', '"red"']);
  valid('background-color', ['white']);
  invalid('background-color', ['0']);
  valid('border-color', ['red blue', 'red green blue black']);
  invalid('border-color', ['red 1px']);
  valid('fill', ['none', '#000', 'context-stroke']);
  invalid('fill', ['empty']);
  valid('caret-color', ['auto', 'red']);
});

describe('cssValueProblem: transforms and effects', () => {
  valid('transform', ['none', 'translateY(-4px) rotate(2deg)', 'translate(10px, 50%)', 'scale(1.1)', 'scale(1, 2)', 'rotate(0)', 'rotate(0.5turn)', 'matrix(1, 0, 0, 1, 10, 20)', 'translate3d(1px, 2px, 3px)', 'rotate3d(1, 1, 0, 45deg)', 'skew(10deg, 5deg)', 'perspective(500px) rotateX(10deg)', 'translateX(calc(100% - 4px))']);
  invalid('transform', ['rotate(45)', 'translate(red)', 'scale()', 'spin(10deg)', 'none rotate(1deg)', 'translateX(1px) 4px', 'matrix(1, 0, 0)', 'translate(1px, 2px, 3px)', 'translate3d(1px, 2px, 3%)', 'perspective(-5px)']);
  valid('translate', ['0 24px', '10px', '50% 10px 2px', 'none']);
  invalid('translate', ['0 0 10%', 'left', '1px 2px 3px 4px']);
  valid('scale', ['0.9', '1 2', '150%', 'none', '1 1 1']);
  invalid('scale', ['big', '1px', '1 1 1 1']);
  valid('rotate', ['-12deg', '0deg', 'x 45deg', '45deg z', '1 1 0 90deg', 'none']);
  invalid('rotate', ['45', 'x y', '1 1 90deg', 'spin']);
  valid('filter', ['none', 'blur(4px)', 'brightness(1.2) contrast(120%)', 'hue-rotate(90deg)', 'drop-shadow(0 2px 4px rgb(0 0 0 / 30%))', 'grayscale()', 'saturate(0)']);
  invalid('filter', ['blur(-1px)', 'blur(red)', 'brightness(-1)', 'glow(2px)', 'drop-shadow(inset 0 1px red)', 'blur(1px, 2px)', 'none blur(1px)']);
  valid('box-shadow', ['none', '0 1px 2px rgba(0, 0, 0, 0.08)', 'inset 0 0 0 1px #ccc', '0 2px 8px red, 0 0 1px blue', '#000 1px 1px', '1px 1px 0 0 red inset',
    '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)']);
  invalid('box-shadow', ['1px', 'red', '1px 1px -2px red', '1px red 1px', '1px 1px red blue', '1px 1px, ', 'inset inset 1px 1px', 'none, 1px 1px']);
  valid('text-shadow', ['0 1px 2px #000']);
  invalid('text-shadow', ['inset 0 1px 2px #000']);
});

describe('cssValueProblem: keywords', () => {
  valid('display', ['flex', 'none', 'inline-block', 'block flex', 'grid']);
  invalid('display', ['flexbox', 'flex flex', 'block flex grid']);
  valid('position', ['sticky']);
  invalid('position', ['top']);
  valid('text-align', ['center', 'justify']);
  invalid('text-align', ['middle']);
  valid('overflow', ['hidden', 'hidden auto']);
  invalid('overflow', ['wrap']);
  valid('font-style', ['italic', 'oblique 10deg']);
  invalid('font-style', ['bold']);
  valid('object-fit', ['cover']);
});

describe('cssValueProblem: what it leaves to the safety check', () => {
  it('accepts any value with var() or env() in it, since only the browser can know what it holds', () => {
    expect(cssValueProblem('box-shadow', 'var(--shadow-md)')).toBeNull();
    expect(cssValueProblem('padding', 'var(--space-md) var(--space-lg) 4px')).toBeNull();
    expect(cssValueProblem('opacity', 'calc(var(--o) * 2)')).toBeNull();
    expect(cssValueProblem('padding-top', 'env(safe-area-inset-top)')).toBeNull();
  });

  it('accepts the global keywords on every property with a grammar', () => {
    for (const property of PROPERTIES_WITH_GRAMMAR) {
      for (const keyword of ['inherit', 'initial', 'unset', 'revert', 'revert-layer']) expect(cssValueProblem(property, keyword)).toBeNull();
    }
  });

  it('has no opinion on properties without a grammar', () => {
    expect(cssValueProblem('background', 'linear-gradient(90deg, #000, #fff)')).toBeNull();
    expect(cssValueProblem('font-family', '"Noto Sans JP", serif')).toBeNull();
    expect(cssValueProblem('transition', 'opacity 200ms')).toBeNull();
  });
});

describe('the grammars on the render path', () => {
  const index = buildTokenIndex(tokens, () => undefined);

  it('resolveDeclaration checks numbers once they are written as CSS', () => {
    expect(resolveDeclaration('opacity', 0.5, index)).toEqual({ ok: true, css: 'opacity: 0.5' });
    expect(resolveDeclaration('opacity', 2, index)).toEqual({ ok: true, css: 'opacity: 2' });
    expect(resolveDeclaration('opacity', 'red', index)).toMatchObject({ ok: false, reason: expect.stringMatching(/a number \(0 to 1\) or a percentage/) });
    expect(resolveDeclaration('zIndex', 1.5, index)).toMatchObject({ ok: false });
    expect(resolveDeclaration('color', 16, index)).toMatchObject({ ok: false });
    expect(resolveDeclaration('padding', 'md lg', index)).toEqual({ ok: true, css: 'padding: var(--space-md) var(--space-lg)' });
  });

  it('keyframes are refused the same way', () => {
    expect(keyframeValueProblem('opacity', 'red', tokens)).toMatch(/not a valid opacity/);
    expect(keyframeValueProblem('transform', 'rotate(45)', tokens)).toMatch(/not a valid transform/);
    expect(keyframeValueProblem('rotate', 45, tokens)).toBeNull();
    expect(keyframeValueProblem('scale', '0.9', tokens)).toBeNull();
  });

  it('a page skips an invalid style or keyframe value with a warning and keeps the rest', () => {
    const doc = makeDoc(
      [node('box', 'text', 'home', { properties: { text: 'Hi' }, style: { opacity: 'red', color: 'primary' }, animations: [{ timelineId: 't1', trigger: 'load' }] })],
      { animations: { t1: { id: 't1', type: 'custom', duration: 300, keyframes: [{ time: 0, properties: { opacity: 'loud' } }, { time: 1, properties: { opacity: 1 } }] } } },
    );
    const result = renderPage(doc, 'home');
    expect(result.css).not.toContain('opacity: red');
    expect(result.css).toContain('color: var(--color-primary)');
    expect(result.css).not.toContain('loud');
    expect(result.css).toContain('opacity: 1');
    expect(result.warnings.map((w) => w.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/Style skipped: "red" is not a valid opacity/),
      expect.stringMatching(/keyframe value was skipped: "loud" is not a valid opacity/),
    ]));
  });
});
