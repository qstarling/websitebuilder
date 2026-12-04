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

/**
 * A page with a heading that fades in when the page loads, a spacer taller than the window, and below it a
 * heading that fades in when scrolled into view.
 */
export function animatedPage(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.animations.fade = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 200 };
  doc.nodes.top = { id: 'top', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Top' }, animations: [{ timelineId: 'fade', trigger: 'load' }] };
  // A slow fade on load, so a hover is sure to come while it still plays, and a pulse while hovered.
  doc.animations.slowFade = { id: 'slowFade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 20000 };
  doc.animations.pulse = { id: 'pulse', type: 'scale', keyframes: [{ time: 0, properties: {} }], duration: 500 };
  doc.nodes.card = {
    id: 'card', type: 'heading', parentId: 'home', order: 0.5, properties: { text: 'Card' },
    animations: [{ timelineId: 'slowFade', trigger: 'load' }, { timelineId: 'pulse', trigger: 'hover', iterations: 'infinite' }],
  };
  doc.nodes.spacer = { id: 'spacer', type: 'container', parentId: 'home', order: 1, style: { height: 3000 } };
  doc.nodes.below = { id: 'below', type: 'heading', parentId: 'home', order: 2, properties: { text: 'Below' }, animations: [{ timelineId: 'fade', trigger: 'in-view' }] };
  return doc;
}
