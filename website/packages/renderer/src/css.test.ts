import { describe, expect, it } from 'vitest';
import { buildTokenIndex, formatNumber, isSafeCssValue, resolveDeclaration, toKebab } from './css.js';
import { styleValueProblem, tokenValueProblem } from './style.js';
import type { RenderWarning } from './types.js';
import { tokens } from './test/fixtures.js';

const index = () => buildTokenIndex(tokens, () => undefined);
const decl = (property: string, value: unknown) => resolveDeclaration(property, value, index());

describe('toKebab / formatNumber', () => {
  it('converts camelCase to kebab-case', () => {
    expect(toKebab('backgroundColor')).toBe('background-color');
    expect(toKebab('text-primary')).toBe('text-primary');
  });

  it('formats numbers without exponents and with at most three decimals', () => {
    expect(formatNumber(16)).toBe('16');
    expect(formatNumber(1.23456)).toBe('1.235');
    expect(formatNumber(0.0000001)).toBe('0');
  });
});

describe('isSafeCssValue', () => {
  it.each([
    '#fff',
    'rgb(0 0 0 / 50%)',
    'calc(100% - 16px)',
    'Inter, system-ui, sans-serif',
    '"Playfair Display", serif',
    'var(--color-primary)',
    'translateY(-4px) rotate(2deg)',
    '"Noto Sans JP", 游ゴシック',
    'linear-gradient(90deg, #000, #fff)',
    `"It's" , 'say "hi"', serif`,
    '"a(b", serif',
  ])('accepts %s', (value) => {
    expect(isSafeCssValue(value)).toBe(true);
  });

  it.each([
    ['', 'empty'],
    ['red; } body { display: none', 'ends the declaration and rule'],
    ['red}', 'closing brace'],
    ['</style><script>', 'tag injection'],
    ['red /* x */', 'comment'],
    ['url(https://evil.example/x.png)', 'url()'],
    ['URL (x)', 'url() with space and case'],
    ['-webkit-image-set("a.png" 1x)', 'image-set'],
    ['expression(alert(1))', 'expression()'],
    ['src("a.woff")', 'src()'],
    ['red !important', 'important'],
    ['@import "x"', 'at-rule'],
    ['a\\62', 'backslash escape'],
    ['calc(1px', 'unbalanced paren'],
    ['1px)', 'stray closing paren'],
    ['"abc', 'unbalanced quote'],
    [`"a'b"c'`, 'mismatched quotes with even counts'],
    [`'a"b' "c'd`, 'string left open by the other quote'],
    ['"(" )', 'paren inside a string does not open a group'],
    ['"a\nb"', 'newline inside a string'],
    ['a'.repeat(501), 'too long'],
  ])('rejects %j (%s)', (value) => {
    expect(isSafeCssValue(value)).toBe(false);
  });
});

describe('buildTokenIndex', () => {
  it('emits a variable for every token, named by category', () => {
    const { declarations } = index();
    expect(declarations).toContain('--color-primary: #ff5a36');
    expect(declarations).toContain('--color-text-primary: #171717');
    expect(declarations).toContain('--space-md: 16px');
    expect(declarations).toContain('--font-family-sans: Inter, system-ui, sans-serif');
    expect(declarations).toContain('--font-size-lg: 18px');
    expect(declarations).toContain('--font-weight-bold: 700');
    expect(declarations).toContain('--line-height-normal: 1.5');
  });

  it('resolves a token by its key or its kebab-case form', () => {
    const { refs } = index();
    expect(refs.color.get('textPrimary')).toBe('var(--color-text-primary)');
    expect(refs.color.get('text-primary')).toBe('var(--color-text-primary)');
  });

  it('includes custom colors', () => {
    const custom = buildTokenIndex(
      { ...tokens, colors: { ...tokens.colors, brandAccent: '#0af' } },
      () => undefined,
    );
    expect(custom.declarations).toContain('--color-brand-accent: #0af');
  });

  it('skips and reports tokens with unsafe names or values, and never references them', () => {
    const warnings: RenderWarning[] = [];
    const built = buildTokenIndex(
      {
        ...tokens,
        colors: { ...tokens.colors, 'bad name': '#000', evil: 'red; } body { x: y', neg: '#111' },
        spacing: { ...tokens.spacing, md: -1 },
      },
      (w) => warnings.push(w),
    );
    expect(warnings.map((w) => w.code)).toEqual(['invalid-token', 'invalid-token', 'invalid-token']);
    expect(built.declarations.join('\n')).not.toContain('body');
    expect(built.refs.color.has('evil')).toBe(false);
    expect(built.refs.spacing.has('md')).toBe(false);
    expect(built.refs.color.has('neg')).toBe(true);
  });

  it('tolerates missing or malformed groups', () => {
    const built = buildTokenIndex({ colors: null, spacing: [], typography: 'nope' } as never, () => undefined);
    expect(built.declarations).toEqual([]);
    expect(buildTokenIndex(undefined, () => undefined).declarations).toEqual([]);
  });
});

describe('resolveDeclaration', () => {
  it('resolves a color token on color properties', () => {
    expect(decl('color', 'primary')).toEqual({ ok: true, css: 'color: var(--color-primary)' });
    expect(decl('backgroundColor', 'surface')).toEqual({ ok: true, css: 'background-color: var(--color-surface)' });
    expect(decl('fill', 'textPrimary')).toEqual({ ok: true, css: 'fill: var(--color-text-primary)' });
  });

  it('keeps literals and unknown names as written', () => {
    expect(decl('color', '#123456')).toEqual({ ok: true, css: 'color: #123456' });
    expect(decl('color', 'rebeccapurple')).toEqual({ ok: true, css: 'color: rebeccapurple' });
  });

  it('resolves spacing tokens, including shorthands, and treats bare numbers as pixels', () => {
    expect(decl('padding', 'md')).toEqual({ ok: true, css: 'padding: var(--space-md)' });
    expect(decl('margin', 'xl lg')).toEqual({ ok: true, css: 'margin: var(--space-xl) var(--space-lg)' });
    expect(decl('marginInlineStart', 'sm')).toEqual({ ok: true, css: 'margin-inline-start: var(--space-sm)' });
    expect(decl('gap', '12 0')).toEqual({ ok: true, css: 'gap: 12px 0' });
  });

  it('resolves typography tokens by property', () => {
    expect(decl('fontSize', 'xl')).toEqual({ ok: true, css: 'font-size: var(--font-size-xl)' });
    expect(decl('fontWeight', 'bold')).toEqual({ ok: true, css: 'font-weight: var(--font-weight-bold)' });
    expect(decl('lineHeight', 'tight')).toEqual({ ok: true, css: 'line-height: var(--line-height-tight)' });
    expect(decl('fontFamily', 'serif')).toEqual({ ok: true, css: 'font-family: var(--font-family-serif)' });
  });

  it('does not resolve a name on a property of another category, so the value is refused', () => {
    // "md" is a spacing token and a font-size token; width and color are neither.
    expect(decl('width', 'md')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a valid width/) });
    expect(decl('color', 'md')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a valid color/) });
  });

  it('formats numbers: pixels by default, bare for unitless properties, and 0 without a unit', () => {
    expect(decl('fontSize', 72)).toEqual({ ok: true, css: 'font-size: 72px' });
    expect(decl('opacity', 0.5)).toEqual({ ok: true, css: 'opacity: 0.5' });
    expect(decl('zIndex', 3)).toEqual({ ok: true, css: 'z-index: 3' });
    expect(decl('lineHeight', 1.5)).toEqual({ ok: true, css: 'line-height: 1.5' });
    expect(decl('margin', 0)).toEqual({ ok: true, css: 'margin: 0' });
    expect(decl('borderRadius', 8)).toEqual({ ok: true, css: 'border-radius: 8px' });
  });

  it.each([
    ['--custom', 'x'],
    ['-moz-binding', 'x'],
    ['behavior', 'x'],
    ['color: red; background', 'x'],
    ['color}', 'x'],
    ['', 'x'],
    ['9color', 'x'],
  ])('rejects the property name %j', (property, value) => {
    expect(decl(property, value).ok).toBe(false);
  });

  it.each([
    ['color', 'red; } body { display: none'],
    ['background', 'url(https://evil.example/x.png)'],
    ['width', 'expression(alert(1))'],
    ['color', Number.NaN],
    ['width', Number.POSITIVE_INFINITY],
    ['color', null],
    ['color', { nested: true }],
    ['color', ['red']],
    ['color', ''],
  ])('rejects %s: %j', (property, value) => {
    expect(decl(property, value).ok).toBe(false);
  });
});

describe('styleValueProblem', () => {
  it('accepts what the renderer writes and explains what it skips', () => {
    expect(styleValueProblem('fontSize', 'md', tokens)).toBeNull();
    expect(styleValueProblem('fontSize', 'md', undefined)).toMatch(/not a valid font-size/);
    expect(styleValueProblem('color', '#fff', undefined)).toBeNull();
    expect(styleValueProblem('color', 'red; }', undefined)).toMatch(/not a safe CSS value/);
    expect(styleValueProblem('background', 'url(x)', undefined)).toMatch(/not a safe CSS value/);
  });
});

describe('radius and shadow tokens', () => {
  it('writes them as custom properties, radii in pixels', () => {
    const { declarations } = index();
    expect(declarations).toContain('--radius-md: 8px');
    expect(declarations).toContain('--radius-full: 9999px');
    expect(declarations).toContain('--shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.08)');
  });

  it('resolves border-radius and box-shadow token names, part by part for radius shorthands', () => {
    expect(decl('borderRadius', 'md')).toEqual({ ok: true, css: 'border-radius: var(--radius-md)' });
    expect(decl('borderRadius', 'lg sm')).toEqual({ ok: true, css: 'border-radius: var(--radius-lg) var(--radius-sm)' });
    expect(decl('borderRadius', '8 50%')).toEqual({ ok: true, css: 'border-radius: 8px 50%' });
    expect(decl('borderTopLeftRadius', 'full')).toEqual({ ok: true, css: 'border-top-left-radius: var(--radius-full)' });
    expect(decl('boxShadow', 'md')).toEqual({ ok: true, css: 'box-shadow: var(--shadow-md)' });
    expect(decl('boxShadow', 'none')).toEqual({ ok: true, css: 'box-shadow: none' });
    // A shadow name means nothing to properties that do not take shadows.
    expect(decl('color', 'md').ok).toBe(false);
  });

  it('skips an unsafe shadow, and a theme without the groups writes no variables for them', () => {
    const warnings: RenderWarning[] = [];
    const built = buildTokenIndex({ ...tokens, shadows: { sm: 'url(x)', md: '0 0 1px red', lg: 'red; }' } }, (w) => warnings.push(w));
    expect(built.declarations.filter((d) => d.startsWith('--shadow-'))).toEqual(['--shadow-md: 0 0 1px red']);
    expect(warnings.map((w) => w.message)).toEqual([
      'Token shadow.sm is not a valid name/value and was skipped.',
      'Token shadow.lg is not a valid name/value and was skipped.',
    ]);
    const { radii: _radii, shadows: _shadows, ...older } = tokens;
    expect(buildTokenIndex(older, () => undefined).declarations.some((d) => /^--(radius|shadow)-/.test(d))).toBe(false);
  });
});

describe('tokenValueProblem', () => {
  it('accepts what the renderer writes and explains what it skips', () => {
    expect(tokenValueProblem('color', 'brandBlue', '#123456')).toBeNull();
    expect(tokenValueProblem('fontFamily', 'sans', '"Noto Sans JP", sans-serif')).toBeNull();
    expect(tokenValueProblem('radius', 'md', 8)).toBeNull();
    expect(tokenValueProblem('fontFamily', 'sans', 'Inter; } body { display: none')).toMatch(/not a safe CSS value/);
    expect(tokenValueProblem('shadow', 'md', 'url(https://evil.example/x.png)')).toMatch(/not a safe CSS value/);
    expect(tokenValueProblem('spacing', 'md', -1)).toMatch(/at least 0/);
    expect(tokenValueProblem('color', 'brand blue', '#fff')).toMatch(/token name/);
  });
});
