import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';

const tokens: SiteDocument['tokens'] = {
  colors: { primary: '#ff5a36', secondary: '#8b5cf6', background: '#f4f1ea', surface: '#fffdf8', textPrimary: '#171717' },
  spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 },
  typography: {
    fontFamily: { sans: 'Inter, system-ui, sans-serif', serif: 'Georgia, serif', mono: 'monospace' },
    fontSize: { xs: 12, sm: 14, md: 16, lg: 18, xl: 20 },
    fontWeight: { regular: 400, medium: 500, bold: 700 },
    lineHeight: { tight: 1.25, normal: 1.5, relaxed: 1.75 },
  },
};

export function node(id: string, type: Node['type'], parentId: string | null, extra: Partial<Node> = {}): Node {
  return { id, type, parentId, ...extra };
}

/** A document whose pages are `{ id: route }`, e.g. `{ home: '/', about: '/about' }`. */
export function makeDoc(routes: Record<string, unknown>, nodes: Node[] = []): SiteDocument {
  return {
    schemaVersion: 10,
    tokens,
    pages: Object.fromEntries(
      Object.entries(routes).map(([id, route]) => [id, { id, route: route as string, title: `Title of ${id}` }]),
    ),
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    animations: {},
    scenes: {},
    assets: {},
  };
}
