import { describe, expect, it } from 'vitest';
import { createEmptyDocument, getTokenErrors, type SiteDocument } from '@portfolio-blog/document';
import { renderPage } from '@portfolio-blog/renderer';
import { themeTokensSchema } from '@portfolio-blog/schema-ts';
import { makeStarterDocument } from './starter-documents';
import { tokenChoices } from './style-editing';
import {
  THEME_GROUPS,
  addGroup,
  allowsCustomTokens,
  customNameProblem,
  groupValues,
  isDefaultGroup,
  isOptionalGroup,
  parseTokenInput,
  removeToken,
  resetGroup,
  schemaKeys,
  setToken,
  tokenRows,
  tokenUsage,
} from './theme-editing';

const page = (doc: SiteDocument) => renderPage(doc, Object.keys(doc.pages)[0]!);

/** A document from before version 6: no radius or shadow tokens. */
function withoutNewGroups(): SiteDocument {
  const doc = makeStarterDocument();
  const { radii: _radii, shadows: _shadows, ...tokens } = doc.tokens;
  return { ...doc, tokens };
}

describe('theme groups', () => {
  it('cover every group of the theme tokens schema', () => {
    const schema = themeTokensSchema as { properties: Record<string, unknown>; $defs: { TypographySpec: { properties: Record<string, unknown> } } };
    const fromSchema = [
      ...Object.keys(schema.properties).filter((key) => key !== 'typography'),
      ...Object.keys(schema.$defs.TypographySpec.properties),
    ].sort();
    expect(THEME_GROUPS.map((group) => group.id).sort()).toEqual(fromSchema);
  });

  it('take their keys, required keys and optional groups from the schema', () => {
    expect(schemaKeys('spacing').keys).toEqual(['xs', 'sm', 'md', 'lg', 'xl', 'xxl']);
    expect([...schemaKeys('colors').required]).toEqual(['primary', 'secondary', 'background', 'surface']);
    expect(schemaKeys('colors').keys).toContain('textSecondary');
    expect(allowsCustomTokens('colors')).toBe(true);
    expect(allowsCustomTokens('spacing')).toBe(false);
    expect(isOptionalGroup('radii')).toBe(true);
    expect(isOptionalGroup('shadows')).toBe(true);
    expect(isOptionalGroup('colors')).toBe(false);
    expect(isOptionalGroup('fontSize')).toBe(false);
  });

  it('list the schema keys first, unset ones too, then custom colors', () => {
    const doc = setToken(makeStarterDocument(), 'colors', 'brandBlue', '#0044ff');
    const rows = tokenRows(doc.tokens, 'colors');
    expect(rows.slice(0, 4).map((row) => [row.key, row.required])).toEqual([
      ['primary', true], ['secondary', true], ['background', true], ['surface', true],
    ]);
    expect(rows.find((row) => row.key === 'warning')).toEqual({ key: 'warning', value: undefined, required: false, custom: false });
    expect(rows.at(-1)).toEqual({ key: 'brandBlue', value: '#0044ff', required: false, custom: true });
  });
});

describe('editing tokens', () => {
  it('sets a token in every kind of group and keeps the theme valid', () => {
    let doc = makeStarterDocument();
    doc = setToken(doc, 'colors', 'primary', '#123456');
    doc = setToken(doc, 'fontFamily', 'serif', '"Playfair Display", serif');
    doc = setToken(doc, 'fontSize', 'xl', 28);
    doc = setToken(doc, 'fontWeight', 'bold', 800);
    doc = setToken(doc, 'lineHeight', 'tight', 1.1);
    doc = setToken(doc, 'spacing', 'md', 20);
    doc = setToken(doc, 'radii', 'md', 12);
    doc = setToken(doc, 'shadows', 'md', '0 2px 4px rgba(0, 0, 0, 0.2)');
    expect(getTokenErrors(doc.tokens)).toEqual([]);
    expect(doc.tokens.typography.fontFamily.serif).toBe('"Playfair Display", serif');
    expect(doc.tokens.typography.fontFamily.sans).toBe(makeStarterDocument().tokens.typography.fontFamily.sans);
    expect(doc.tokens.radii?.md).toBe(12);

    const css = page(doc).css;
    for (const declaration of [
      '--color-primary: #123456',
      '--font-family-serif: "Playfair Display", serif',
      '--font-size-xl: 28px',
      '--font-weight-bold: 800',
      '--line-height-tight: 1.1',
      '--space-md: 20px',
      '--radius-md: 12px',
      '--shadow-md: 0 2px 4px rgba(0, 0, 0, 0.2)',
    ]) expect(css).toContain(declaration);
  });

  it('keeps a token in its place when it changes', () => {
    const doc = setToken(makeStarterDocument(), 'spacing', 'xs', 2);
    expect(Object.keys(doc.tokens.spacing)).toEqual(['xs', 'sm', 'md', 'lg', 'xl', 'xxl']);
  });

  it('offers edited and added tokens in the Style panel', () => {
    let doc = setToken(makeStarterDocument(), 'colors', 'brandBlue', '#0044ff');
    doc = setToken(doc, 'radii', 'md', 10);
    expect(tokenChoices(doc.tokens, 'color')).toContainEqual({ name: 'brandBlue', value: '#0044ff' });
    expect(tokenChoices(doc.tokens, 'radius')).toContainEqual({ name: 'md', value: '10px' });
    expect(tokenChoices(doc.tokens, 'shadow').map((choice) => choice.name)).toEqual(['sm', 'md', 'lg']);
  });

  it('adds an optional group with its defaults to an older document, and only once', () => {
    const old = withoutNewGroups();
    expect(groupValues(old.tokens, 'radii')).toBeUndefined();
    expect(page(old).css).not.toContain('--radius-');
    const added = addGroup(old, 'radii');
    expect(added.tokens.radii).toEqual(createEmptyDocument().tokens.radii);
    expect(page(added).css).toContain('--radius-full: 9999px');
    const edited = setToken(added, 'radii', 'sm', 2);
    expect(addGroup(edited, 'radii')).toBe(edited);
  });

  it('resets a group to the defaults, keeping custom colors', () => {
    let doc = setToken(makeStarterDocument(), 'colors', 'brandBlue', '#0044ff');
    expect(isDefaultGroup(doc.tokens, 'colors')).toBe(false);
    doc = resetGroup(doc, 'colors');
    expect(isDefaultGroup(doc.tokens, 'colors')).toBe(true);
    expect(doc.tokens.colors.primary).toBe(createEmptyDocument().tokens.colors.primary);
    expect(doc.tokens.colors.brandBlue).toBe('#0044ff');
    expect(isDefaultGroup(resetGroup(setToken(doc, 'spacing', 'md', 99), 'spacing').tokens, 'spacing')).toBe(true);
  });

  it('removes a custom color', () => {
    const doc = removeToken(setToken(makeStarterDocument(), 'colors', 'brandBlue', '#0044ff'), 'colors', 'brandBlue');
    expect(doc.tokens.colors.brandBlue).toBeUndefined();
    expect(getTokenErrors(doc.tokens)).toEqual([]);
  });
});

describe('checking typed values', () => {
  it('stores numbers for number groups and text for the rest', () => {
    expect(parseTokenInput('spacing', 'md', ' 24 ')).toEqual({ ok: true, value: 24 });
    expect(parseTokenInput('lineHeight', 'normal', '1.4')).toEqual({ ok: true, value: 1.4 });
    expect(parseTokenInput('colors', 'primary', 'rgb(0 0 0 / 50%)')).toEqual({ ok: true, value: 'rgb(0 0 0 / 50%)' });
    expect(parseTokenInput('shadows', 'sm', 'none')).toEqual({ ok: true, value: 'none' });
  });

  it.each([
    ['spacing', 'md', '', /enter a number/],
    ['spacing', 'md', 'big', /enter a number/],
    ['radii', 'md', '-2', /at least 0/],
    ['colors', 'primary', 'blurple', /CSS color/],
    ['colors', 'primary', 'var(--x)', /CSS color/],
    ['fontFamily', 'sans', '', /enter a value/],
    ['fontFamily', 'sans', 'Inter; } body { display: none', /not a safe CSS value/],
    ['fontFamily', 'sans', '"Inter', /not a safe CSS value/],
    ['shadows', 'md', 'url(https://evil.example/x.png)', /not a safe CSS value/],
    ['shadows', 'md', '0 0 1px red /* */', /not a safe CSS value/],
  ] as const)('refuses %s.%s = %j, as the renderer would skip it', (group, key, input, message) => {
    const parsed = parseTokenInput(group, key, input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(message);
  });

  it('checks a custom color name, including names that would share a CSS variable', () => {
    const tokens = setToken(makeStarterDocument(), 'colors', 'brandBlue', '#0044ff').tokens;
    expect(customNameProblem(tokens, 'colors', 'accent')).toBeNull();
    expect(customNameProblem(tokens, 'colors', '')).toMatch(/Enter a name/);
    expect(customNameProblem(tokens, 'colors', 'Brand Blue')).toMatch(/letters and digits/);
    expect(customNameProblem(tokens, 'colors', 'brand-blue')).toMatch(/already a color called brandBlue/);
    expect(customNameProblem(tokens, 'colors', 'warning')).toMatch(/already a color called warning/);
    expect(customNameProblem(tokens, 'colors', 'text-primary')).toMatch(/already a color called textPrimary/);
  });
});

describe('token usage', () => {
  it('counts the elements whose style names a token for a property of its kind', () => {
    const doc = makeStarterDocument();
    const node = (id: string, style: Record<string, string | number>, responsive?: Record<string, string | number>) => ({
      id, type: 'container' as const, parentId: 'home', style,
      ...(responsive ? { responsiveStyle: [{ breakpoint: 'desktop', style: responsive }] } : {}),
    });
    const used: SiteDocument = {
      ...doc,
      nodes: {
        a: node('a', { borderRadius: 'md lg' }),
        b: node('b', {}, { 'border-radius': 'md' }),
        // `md` here is a spacing token, not a radius.
        c: node('c', { padding: 'md' }),
        d: node('d', { boxShadow: 'md', color: 'brandBlue' }),
      },
    };
    expect(tokenUsage(used, 'radii', 'md')).toBe(2);
    expect(tokenUsage(used, 'radii', 'lg')).toBe(1);
    expect(tokenUsage(used, 'spacing', 'md')).toBe(1);
    expect(tokenUsage(used, 'shadows', 'md')).toBe(1);
    expect(tokenUsage(used, 'colors', 'brandBlue')).toBe(1);
    expect(tokenUsage(used, 'colors', 'primary')).toBe(0);
  });
});
