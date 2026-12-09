/** The documents a new project starts from: a blank one, or the sample portfolio a first visit opens with. */

import { createEmptyDocument, type Node, type SiteDocument } from '@portfolio-blog/document';

/** A document with the editor's palette and one empty Home page. */
export function makeBlankDocument(): SiteDocument {
  const document = createEmptyDocument();
  document.tokens.colors = {
    ...document.tokens.colors,
    primary: '#ff5a36',
    background: '#f4f1ea',
    surface: '#fffdf8',
    textPrimary: '#171717',
  };
  document.pages.home = {
    id: 'home',
    route: '/',
    title: 'Home',
  };
  return document;
}

/** The sample portfolio a first visit opens with. */
export function makeStarterDocument(): SiteDocument {
  const document = makeBlankDocument();
  // The look lives in each node's `style` (token names like "serif" or "xxl", or literals), so the
  // canvas and a published page are rendered from the same data by the same renderer.
  const nodes: Node[] = [
    { id: 'hero', type: 'section', parentId: 'home', order: 0, properties: { label: 'Hero' },
      style: { padding: '0 xxl xxl' } },
    { id: 'eyebrow', type: 'text', parentId: 'hero', order: 0,
      properties: { text: 'Independent designer & developer' },
      style: { marginTop: 76, color: '#6b6a63', fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'name', type: 'heading', parentId: 'hero', order: 1, properties: { text: 'Avery Stone', level: 1 },
      style: { marginTop: 14, maxWidth: 650, fontFamily: 'serif', fontSize: 72, lineHeight: 0.93, letterSpacing: '-.055em', fontWeight: 500 } },
    { id: 'intro', type: 'text', parentId: 'hero', order: 2,
      properties: { text: 'I design expressive digital products with sharp visual systems and thoughtful motion.' },
      style: { marginTop: 30, maxWidth: 470, color: '#57574f', fontSize: 'lg', lineHeight: 1.55 } },
    { id: 'project', type: 'container', parentId: 'hero', order: 3, properties: { label: 'Selected work' },
      style: { marginTop: 58 } },
    { id: 'project-label', type: 'text', parentId: 'project', order: 0, properties: { text: 'Selected work' },
      style: { marginBottom: 13, fontSize: 11, textTransform: 'uppercase', letterSpacing: '.12em' } },
    { id: 'project-card', type: 'container', parentId: 'project', order: 1, properties: { label: 'Project card' },
      style: { height: 250, display: 'grid', alignContent: 'end', gap: 8, padding: 24, background: '#1d1d1b', color: '#fff' } },
    { id: 'project-index', type: 'text', parentId: 'project-card', order: 0, properties: { text: '01' },
      style: { color: '#aaa99f', fontSize: 11 } },
    { id: 'project-title', type: 'heading', parentId: 'project-card', order: 1,
      properties: { text: 'Brand System', level: 3 },
      style: { fontFamily: 'serif', fontSize: 34, fontWeight: 400 } },
  ];
  for (const node of nodes) document.nodes[node.id] = node;
  return { ...document, site: { name: 'Studio Sample', nav: [{ label: 'Home', page: 'home' }], header: {}, footer: { text: '© Studio Sample' } } };
}
