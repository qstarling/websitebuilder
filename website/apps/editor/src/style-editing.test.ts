import { createEmptyDocument, getNodeErrors, type Node, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import {
  boxAt,
  colorPreview,
  otherProperties,
  parseStyleInput,
  setStyle,
  splitBox,
  styleAt,
  targetLayer,
  tokenChoices,
} from './style-editing';

function docWith(node: Partial<Node>): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.box = { id: 'box', type: 'text', parentId: 'home', ...node };
  return doc;
}
const box = (doc: SiteDocument) => doc.nodes.box!;

const MOBILE = 390;
const TABLET = 800; // md
const DESKTOP = 1100; // lg

describe('reading styles', () => {
  const node = box(docWith({
    style: { fontSize: 16, 'font-weight': 'bold' },
    responsiveStyle: [
      { breakpoint: 'lg', style: { fontSize: 40 } },
      { breakpoint: 'md', style: { fontSize: 'xl' } },
    ],
  }));

  it('walks style then the overrides that apply, narrowest first, in either spelling', () => {
    expect(styleAt(node, 'font-size', MOBILE)).toEqual({ value: 16, from: null });
    expect(styleAt(node, 'font-size', TABLET)).toEqual({ value: 'xl', from: 'md' });
    expect(styleAt(node, 'font-size', DESKTOP)).toEqual({ value: 40, from: 'lg' });
    expect(styleAt(node, 'font-weight', DESKTOP)).toEqual({ value: 'bold', from: null });
    expect(styleAt(node, 'color', DESKTOP)).toBeUndefined();
  });

  it('reads box sides from the shorthand and longhands in cascade order', () => {
    const n = box(docWith({ style: { padding: '0 xxl xxl', paddingTop: 8 }, responsiveStyle: [{ breakpoint: 'md', style: { padding: 'md' } }] }));
    expect(boxAt(n, 'padding', MOBILE)).toEqual({
      top: { value: 8, from: null },
      right: { value: 'xxl', from: null },
      bottom: { value: 'xxl', from: null },
      left: { value: 'xxl', from: null },
    });
    expect(boxAt(n, 'padding', TABLET).top).toEqual({ value: 'md', from: 'md' });
  });

  it('splits shorthands by the CSS rules', () => {
    expect(splitBox(4)).toEqual({ top: 4, right: 4, bottom: 4, left: 4 });
    expect(splitBox('1 2')).toEqual({ top: '1', right: '2', bottom: '1', left: '2' });
    expect(splitBox('1 2 3 4')).toEqual({ top: '1', right: '2', bottom: '3', left: '4' });
    expect(splitBox('1 2 3 4 5')).toBeNull();
  });

  it('lists the properties the panel has no field for', () => {
    const n = box(docWith({ style: { maxWidth: 650, color: 'red', marginTop: 4 }, responsiveStyle: [{ breakpoint: 'md', style: { maxWidth: 800, display: 'grid' } }] }));
    const known = new Set(['color', 'margin']);
    expect(otherProperties(n, MOBILE, known).map((p) => p.property)).toEqual(['max-width']);
    expect(otherProperties(n, TABLET, known)).toEqual([
      { property: 'max-width', reading: { value: 800, from: 'md' } },
      { property: 'display', reading: { value: 'grid', from: 'md' } },
    ]);
  });
});

describe('setStyle', () => {
  it('puts a property set for the first time into style, whatever the width', () => {
    const doc = setStyle(docWith({}), 'box', 'fontSize', 'lg', DESKTOP);
    expect(box(doc).style).toEqual({ fontSize: 'lg' });
    expect(box(doc).responsiveStyle).toBeUndefined();
  });

  it('saves a change to a property already set at the breakpoint being previewed', () => {
    let doc = docWith({ style: { fontSize: 16 } });
    doc = setStyle(doc, 'box', 'font-size', 28, DESKTOP);
    expect(box(doc).style).toEqual({ fontSize: 16 });
    expect(box(doc).responsiveStyle).toEqual([{ breakpoint: 'lg', style: { fontSize: 28 } }]);
    doc = setStyle(doc, 'box', 'font-size', 32, DESKTOP);
    expect(box(doc).responsiveStyle).toEqual([{ breakpoint: 'lg', style: { fontSize: 32 } }]);
    // Mobile is the narrowest breakpoint, so it edits the style every width starts from.
    doc = setStyle(doc, 'box', 'font-size', 14, MOBILE);
    expect(box(doc).style).toEqual({ fontSize: 14 });
    expect(getNodeErrors(box(doc), 'box')).toEqual([]);
  });

  it('treats a box shorthand as setting its sides', () => {
    const doc = setStyle(docWith({ style: { padding: 8 } }), 'box', 'padding-top', 20, TABLET);
    expect(box(doc).responsiveStyle).toEqual([{ breakpoint: 'md', style: { paddingTop: 20 } }]);
    expect(targetLayer(box(doc), 'padding-left', TABLET)).toBe('md');
  });

  it('removes an override, falling back to the narrower value, and drops empty layers', () => {
    let doc = docWith({ style: { color: 'red' }, responsiveStyle: [{ breakpoint: 'md', style: { color: 'blue' } }] });
    doc = setStyle(doc, 'box', 'color', undefined, TABLET);
    expect(box(doc).responsiveStyle).toBeUndefined();
    expect(styleAt(box(doc), 'color', TABLET)).toEqual({ value: 'red', from: null });
    doc = setStyle(doc, 'box', 'color', undefined, MOBILE);
    expect(box(doc).style).toBeUndefined();
  });

  it('for every size, writes style and clears the property from every override', () => {
    const doc = setStyle(
      docWith({ style: { color: 'red' }, responsiveStyle: [{ breakpoint: 'md', style: { color: 'blue', margin: 4 } }, { breakpoint: 'lg', style: { color: 'green' } }] }),
      'box', 'color', 'primary', DESKTOP, { allSizes: true },
    );
    expect(box(doc).style).toEqual({ color: 'primary' });
    expect(box(doc).responsiveStyle).toEqual([{ breakpoint: 'md', style: { margin: 4 } }]);
  });

  it('keeps a key’s spelling and moves it last, so it beats a shorthand written after it', () => {
    const doc = setStyle(docWith({ style: { 'padding-top': 1, padding: 8 } }), 'box', 'padding-top', 20, MOBILE);
    expect(Object.entries(box(doc).style!)).toEqual([['padding', 8], ['padding-top', 20]]);
  });

  it('replaces a box’s longhands when its shorthand is set', () => {
    const doc = setStyle(docWith({ style: { paddingTop: 1, marginLeft: 2, color: 'red' } }), 'box', 'padding', 'md', MOBILE);
    expect(box(doc).style).toEqual({ marginLeft: 2, color: 'red', padding: 'md' });
  });
});

describe('input and tokens', () => {
  it('stores plain numbers as numbers and everything else as text', () => {
    expect(parseStyleInput(' 16 ')).toBe(16);
    expect(parseStyleInput('1.5')).toBe(1.5);
    expect(parseStyleInput('2rem')).toBe('2rem');
    expect(parseStyleInput('  ')).toBeUndefined();
  });

  it('offers the theme’s tokens with their values', () => {
    const { tokens } = createEmptyDocument();
    expect(tokenChoices(tokens, 'spacing')[0]).toEqual({ name: 'xs', value: `${tokens.spacing.xs}px` });
    expect(tokenChoices(tokens, 'fontFamily').map((t) => t.name)).toEqual(['sans', 'serif', 'mono']);
    expect(tokenChoices(tokens, 'color').map((t) => t.name)).toContain('primary');
  });

  it('previews a color token or a hex value as a swatch color', () => {
    const { tokens } = createEmptyDocument();
    expect(colorPreview(tokens, 'primary')).toBe(String(tokens.colors.primary).toLowerCase());
    expect(colorPreview(tokens, '#FA0')).toBe('#ffaa00');
    expect(colorPreview(tokens, 'rgb(0 0 0)')).toBeUndefined();
  });
});
