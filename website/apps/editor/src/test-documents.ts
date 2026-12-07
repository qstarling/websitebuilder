/** Documents the tests build. Not part of the editor. */

import { addNodeToParent, createEmptyDocument, type Node, type SiteDocument } from '@portfolio-blog/document';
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
 * A page with every kind of play, each on its own elements:
 * - at the top, a heading that fades in on load, and a card that fades in slowly and pulses while hovered;
 * - a button that toggles a fade (`x`) on a panel, a form whose fade plays while something in it has focus, and a
 *   heading whose fade plays while another heading (not an ancestor) is hovered;
 * - below a spacer taller than the window, a heading that fades in when scrolled into view;
 * - below another, a list whose three items fade in in turn, 80 ms apart, when the list scrolls into view;
 * - below another, three scroll-linked fades: one over the entry of its own element, one over its cover, one over
 *   the page, with room below to scroll past them.
 */
export function animatedPage(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.animations.fade = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 200 };
  doc.animations.x = { id: 'x', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 200 };
  doc.animations.line = { id: 'line', type: 'fade', keyframes: [{ time: 0, properties: {} }], easing: 'linear' };
  // A slow fade, so a hover or focus is sure to come while it still plays, and a pulse while hovered.
  doc.animations.slowFade = { id: 'slowFade', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 20000 };
  doc.animations.pulse = { id: 'pulse', type: 'scale', keyframes: [{ time: 0, properties: {} }], duration: 500 };
  const add = (id: string, type: Node['type'], order: number, extra: Partial<Node> = {}, parentId = 'home') => {
    doc.nodes[id] = { id, type, parentId, order, ...extra };
  };
  const heading = (text: string) => ({ properties: { text } });
  add('top', 'heading', 0, { ...heading('Top'), animations: [{ timelineId: 'fade', trigger: 'load' }] });
  add('card', 'heading', 0.5, { ...heading('Card'), animations: [{ timelineId: 'slowFade', trigger: 'load' }, { timelineId: 'pulse', trigger: 'hover', iterations: 'infinite' }] });
  add('toggle', 'button', 0.6, { properties: { label: 'Toggle' } });
  add('panel', 'heading', 0.7, { ...heading('Panel'), animations: [{ timelineId: 'x', trigger: 'click', triggerNodeId: 'toggle' }] });
  add('form', 'container', 0.8, { animations: [{ timelineId: 'slowFade', trigger: 'focus' }] });
  add('send', 'button', 0, { properties: { label: 'Send' } }, 'form');
  add('source', 'heading', 0.9, heading('Hover me'));
  add('target', 'heading', 0.95, { ...heading('Target'), animations: [{ timelineId: 'slowFade', trigger: 'hover', triggerNodeId: 'source' }] });
  add('spacer', 'container', 1, { style: { height: 3000 } });
  add('below', 'heading', 2, { ...heading('Below'), animations: [{ timelineId: 'fade', trigger: 'in-view' }] });
  add('spacer2', 'container', 3, { style: { height: 3000 } });
  add('list', 'container', 4, { animations: [{ timelineId: 'fade', trigger: 'in-view', stagger: { step: 80 } }] });
  for (const i of [0, 1, 2]) add(`item${i}`, 'text', i, { properties: { text: `Item ${i}` } }, 'list');
  add('spacer3', 'container', 5, { style: { height: 3000 } });
  add('entry', 'container', 6, { style: { height: 200 }, animations: [{ timelineId: 'line', trigger: 'scroll', scroll: { source: 'view', range: 'entry' } }] });
  add('cover', 'container', 7, { style: { height: 200 }, animations: [{ timelineId: 'line', trigger: 'scroll', scroll: { source: 'view' } }] });
  add('pageLinked', 'container', 8, { style: { height: 200 }, animations: [{ timelineId: 'line', trigger: 'scroll', scroll: { source: 'page' } }] });
  add('spacer4', 'container', 9, { style: { height: 3000 } });
  return doc;
}
