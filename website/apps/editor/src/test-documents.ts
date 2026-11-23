/** Documents the tests build. Not part of the editor. */

import { addNodeToParent, createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { insertInstance } from './components';

/**
 * Components `c1` to `c<levels>`, and an empty component `holder`, none of them on the Home page:
 * c1 holds ten texts, and each one after it ten instances of the one before, so each level renders
 * about ten times the nodes of the last.
 */
export function nestedComponents(levels: number): SiteDocument {
  let doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  const component = (id: string, label: string) => ({ id, type: 'container' as const, parentId: null, properties: { label } });
  doc = { ...doc, nodes: { ...doc.nodes, holder: component('holder', 'Holder') } };
  for (let level = 1; level <= levels; level++) {
    const id = `c${level}`;
    doc = { ...doc, nodes: { ...doc.nodes, [id]: component(id, `Level ${level}`) } };
    for (let i = 0; i < 10; i++) {
      doc = level === 1 ? addNodeToParent(doc, id, 'text', { text: `Text ${i}` }).document : insertInstance(doc, `c${level - 1}`, id).document;
    }
  }
  return doc;
}
