import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';

type Rect = { breakpoint: string; x: number; y: number; width: number; height: number };

export const rect = (breakpoint: string, x: number, y: number, width: number, height: number): Rect => ({
  breakpoint,
  x,
  y,
  width,
  height,
});

export function node(id: string, type: Node['type'], parentId: string, extra: Partial<Node> = {}): Node {
  return { id, type, parentId, ...extra };
}

/** A minimal valid document with one page, `home`. */
export function makeDoc(nodes: Node[]): SiteDocument {
  return {
    schemaVersion: 13,
    tokens: {
      colors: { primary: '#ff5a36', secondary: '#8b5cf6', background: '#f4f1ea', surface: '#fffdf8', textPrimary: '#171717' },
      spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 },
      typography: {
        fontFamily: { sans: 'Inter, system-ui, sans-serif', serif: 'Georgia, serif', mono: 'monospace' },
        fontSize: { xs: 12, sm: 14, md: 16, lg: 18, xl: 20 },
        fontWeight: { regular: 400, medium: 500, bold: 700 },
        lineHeight: { tight: 1.25, normal: 1.5, relaxed: 1.75 },
      },
    },
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    animations: {},
    scenes: {},
    assets: {},
  };
}

/**
 * Pages that exercise every layout rule: rects per breakpoint, containment (including a
 * container whose children overflow its rect), static blocks, and flow containers with
 * gaps, padding, alignment, wrapping, nested flows, and content-sized text.
 */
export const PARITY_PAGES: Record<string, SiteDocument> = {
  positioned: makeDoc([
    node('hero', 'section', 'home', { order: 0, layout: [rect('base', 0, 0, 360, 200), rect('md', 40, 24, 700, 320)] }),
    node('title', 'container', 'hero', { layout: [rect('base', 16, 16, 200, 40), rect('lg', 48, 48, 400, 64)] }),
    node('badge', 'container', 'hero', { order: 1, layout: [rect('base', 300, 260, 50, 50.5)] }),
    node('below', 'section', 'home', { order: 1 }),
    node('below-box', 'container', 'below', { layout: [rect('base', 10, 10, 100, 30.25)] }),
    node('empty', 'container', 'home', { order: 2 }),
  ]),
  flow: makeDoc([
    node('stack', 'section', 'home', {
      order: 0,
      flow: [
        { breakpoint: 'base', direction: 'column', gap: 12, padding: 16 },
        { breakpoint: 'md', direction: 'row', gap: 24, padding: 32, align: 'center', justify: 'space-between' },
      ],
    }),
    node('s1', 'container', 'stack', { order: 0, layout: [rect('base', 0, 0, 120, 80), rect('lg', 0, 0, 200, 120)] }),
    node('s2', 'container', 'stack', { order: 1, layout: [rect('base', 50, 50, 90, 140)] }),
    node('s3', 'text', 'stack', { order: 2, properties: { text: 'Some words that take up space' } }),
    node('grid', 'container', 'home', {
      order: 1,
      layout: [rect('base', 8, 600, 340, 10)],
      flow: [{ breakpoint: 'base', direction: 'row', gap: 10, padding: 5, wrap: true, justify: 'center', align: 'end' }],
    }),
    ...['g1', 'g2', 'g3', 'g4', 'g5'].map((id, i) =>
      node(id, 'container', 'grid', { order: i, layout: [rect('base', 0, 0, 100 + i * 7, 40 + i * 9)] }),
    ),
    node('nested', 'container', 'grid', {
      order: 9,
      layout: [rect('base', 0, 0, 150, 30)],
      flow: [{ breakpoint: 'base', direction: 'column', gap: 4, padding: 6, align: 'start' }],
    }),
    node('n1', 'container', 'nested', { order: 0, layout: [rect('base', 0, 0, 60, 20)] }),
    node('n2', 'container', 'nested', { order: 1, layout: [rect('base', 0, 0, 80, 25)] }),
    node('holder', 'container', 'grid', { order: 10, layout: [rect('base', 0, 0, 90, 20)] }),
    node('holder-kid', 'container', 'holder', { layout: [rect('base', 5, 5, 20, 45)] }),
  ]),
  edges: makeDoc([
    // Single-line row whose rect height (a minimum) is taller than its items: stretch fills it.
    node('tall-row', 'container', 'home', {
      order: 0,
      layout: [rect('base', 0, 0, 300, 120)],
      flow: [{ breakpoint: 'base', direction: 'row', gap: 8, padding: 10 }],
    }),
    node('tr-fixed', 'container', 'tall-row', { order: 0, layout: [rect('base', 0, 0, 50, 30)] }),
    node('tr-stretch', 'container', 'tall-row', { order: 1 }),
    node('tr-stretch-kid', 'container', 'tr-stretch', { layout: [rect('base', 0, 0, 40, 20)] }),
    // Items wider than the container do not shrink; they overflow.
    node('overflow', 'container', 'home', {
      order: 1,
      layout: [rect('base', 0, 200, 200, 40)],
      flow: [{ breakpoint: 'base', direction: 'row', justify: 'end', gap: 5 }],
    }),
    node('o1', 'container', 'overflow', { order: 0, layout: [rect('base', 0, 0, 150, 40)] }),
    node('o2', 'container', 'overflow', { order: 1, layout: [rect('base', 0, 0, 150, 40)] }),
    // A static flow container (no rect) in normal flow, centred column, with a long text item.
    node('static-flow', 'section', 'home', {
      order: 2,
      flow: [
        { breakpoint: 'sm', direction: 'column', align: 'center', gap: 6, padding: 12 },
        { breakpoint: 'lg', direction: 'row', align: 'start', justify: 'center', gap: 20, padding: 12 },
      ],
    }),
    node('sf-a', 'container', 'static-flow', { order: 0, layout: [rect('base', 0, 0, 140, 60)] }),
    node('sf-text', 'text', 'static-flow', {
      order: 1,
      properties: { text: 'A longer run of text that has to wrap once the row runs out of room for it, at least on the narrower widths.' },
    }),
    node('sf-heading', 'heading', 'static-flow', { order: 2, properties: { text: 'Heading', level: 3 } }),
    node('sf-image', 'image', 'static-flow', { order: 3, layout: [rect('base', 0, 0, 64, 48)], properties: { src: '/pixel.png', alt: 'A pixel' } }),
    node('after', 'container', 'home', { order: 3 }),
    node('after-kid', 'container', 'after', { layout: [rect('md', 20, 0, 30, 30)] }),
  ]),
};
