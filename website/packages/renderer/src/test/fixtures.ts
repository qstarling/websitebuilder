import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';

export const tokens: SiteDocument['tokens'] = {
  colors: {
    primary: '#ff5a36',
    secondary: '#8b5cf6',
    background: '#f4f1ea',
    surface: '#fffdf8',
    textPrimary: '#171717',
  },
  spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 },
  typography: {
    fontFamily: { sans: 'Inter, system-ui, sans-serif', serif: 'Georgia, serif', mono: 'monospace' },
    fontSize: { xs: 12, sm: 14, md: 16, lg: 18, xl: 20 },
    fontWeight: { regular: 400, medium: 500, bold: 700 },
    lineHeight: { tight: 1.25, normal: 1.5, relaxed: 1.75 },
  },
  radii: { sm: 4, md: 8, lg: 16, full: 9999 },
  shadows: { sm: '0 1px 2px rgba(0, 0, 0, 0.08)', md: '0 4px 12px rgba(0, 0, 0, 0.12)', lg: '0 12px 32px rgba(0, 0, 0, 0.16)' },
};

export function node(id: string, type: Node['type'], parentId: string | null = 'home', extra: Partial<Node> = {}): Node {
  return { id, type, parentId, ...extra };
}

/** A document with one page, `home`, holding the given nodes. */
export function makeDoc(nodes: Node[] = [], overrides: Partial<SiteDocument> = {}): SiteDocument {
  return {
    schemaVersion: 11,
    tokens,
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    animations: {},
    scenes: {},
    assets: {},
    ...overrides,
  };
}

/** The count of non-overlapping occurrences of `needle` in `haystack`. */
export function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}
