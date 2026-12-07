/** Documents the tests build. Not part of the editor. */

import { addNodeToParent, createEmptyDocument, type Node, type ScrollLink, type SiteDocument, type Timeline } from '@portfolio-blog/document';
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
 * - a button that toggles a fade (`x`) on a panel, two instances of a component whose button toggles the same fade on
 *   its own text, a form whose fade plays while something in it has focus, and a heading whose fade plays while
 *   another heading (not an ancestor) is hovered;
 * - below a spacer taller than the window, a heading that fades in when scrolled into view;
 * - below another, a list whose three items fade in in turn, 80 ms apart, when the list scrolls into view;
 * - below another, three scroll-linked fades: one over the entry of its own element, one over its cover, one over
 *   the page, with room below to scroll past them.
 */
export function animatedPage(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  const timeline = (id: string, type: Timeline['type'], more: Partial<Timeline>) => {
    doc.animations[id] = { id, type, keyframes: [{ time: 0, properties: {} }], ...more };
  };
  timeline('fade', 'fade', { duration: 200 });
  timeline('x', 'fade', { duration: 200 });
  timeline('line', 'fade', { easing: 'linear' });
  // A slow fade, so a hover or focus is sure to come while it still plays, and a pulse while hovered.
  timeline('slowFade', 'fade', { duration: 20000 });
  timeline('pulse', 'scale', { duration: 500 });
  const add = (id: string, type: Node['type'], order: number, extra: Partial<Node> = {}, parentId: string | null = 'home') => {
    doc.nodes[id] = { id, type, parentId, order, ...extra };
  };
  const heading = (text: string) => ({ properties: { text } });
  const spacer = (id: string, order: number) => add(id, 'container', order, { style: { height: 3000 } });
  const scrollLinked = (id: string, order: number, scroll: ScrollLink) =>
    add(id, 'container', order, { style: { height: 200 }, animations: [{ timelineId: 'line', trigger: 'scroll', scroll }] });
  add('top', 'heading', 0, { ...heading('Top'), animations: [{ timelineId: 'fade', trigger: 'load' }] });
  add('card', 'heading', 0.5, { ...heading('Card'), animations: [{ timelineId: 'slowFade', trigger: 'load' }, { timelineId: 'pulse', trigger: 'hover', iterations: 'infinite' }] });
  add('toggle', 'button', 0.6, { properties: { label: 'Toggle' } });
  add('panel', 'heading', 0.7, { ...heading('Panel'), animations: [{ timelineId: 'x', trigger: 'click', triggerNodeId: 'toggle' }] });
  // A component whose button toggles its own text, shown twice: each instance's button plays only its own copy.
  add('chip', 'container', 0, {}, null);
  add('chipToggle', 'button', 0, { properties: { label: 'Chip' } }, 'chip');
  add('chipText', 'heading', 1, { ...heading('Chip text'), animations: [{ timelineId: 'x', trigger: 'click', triggerNodeId: 'chipToggle' }] }, 'chip');
  for (const [id, order] of [['chipA', 0.71], ['chipB', 0.72]] as const) add(id, 'component', order, { properties: { component: 'chip' } });
  add('form', 'container', 0.8, { animations: [{ timelineId: 'slowFade', trigger: 'focus' }] });
  add('send', 'button', 0, { properties: { label: 'Send' } }, 'form');
  add('source', 'heading', 0.9, heading('Hover me'));
  add('target', 'heading', 0.95, { ...heading('Target'), animations: [{ timelineId: 'slowFade', trigger: 'hover', triggerNodeId: 'source' }] });
  spacer('spacer', 1);
  add('below', 'heading', 2, { ...heading('Below'), animations: [{ timelineId: 'fade', trigger: 'in-view' }] });
  spacer('spacer2', 3);
  add('list', 'container', 4, { animations: [{ timelineId: 'fade', trigger: 'in-view', stagger: { step: 80 } }] });
  for (const i of [0, 1, 2]) add(`item${i}`, 'text', i, { properties: { text: `Item ${i}` } }, 'list');
  spacer('spacer3', 5);
  scrollLinked('entry', 6, { source: 'view', range: 'entry' });
  scrollLinked('cover', 7, { source: 'view' });
  scrollLinked('pageLinked', 8, { source: 'page' });
  spacer('spacer4', 9);
  return doc;
}

/**
 * A page for the Timeline dock: a heading "Hero" that plays `rise` (opacity 0.2 to 0.8 over a second) on load, a
 * list whose three items fade in turn, 80 ms apart, when it scrolls into view, and an instance of a component "Card"
 * whose text plays `bad` (a keyframe value the renderer skips) on load.
 */
export function timelinePage(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.animations.rise = { id: 'rise', type: 'custom', duration: 1000, easing: 'linear', keyframes: [{ time: 0, properties: { opacity: 0.2 } }, { time: 1, properties: { opacity: 0.8 } }] };
  doc.animations.fade = { id: 'fade', type: 'fade', duration: 200, keyframes: [{ time: 0, properties: {} }] };
  doc.animations.bad = { id: 'bad', type: 'custom', keyframes: [{ time: 0, properties: { opacity: 'loud' } }, { time: 1, properties: { opacity: 1 } }] };
  const add = (node: Node) => { doc.nodes[node.id] = node; };
  add({ id: 'hero', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hero' }, animations: [{ timelineId: 'rise', trigger: 'load' }] });
  add({ id: 'list', type: 'container', parentId: 'home', order: 1, properties: { label: 'List' }, animations: [{ timelineId: 'fade', trigger: 'in-view', stagger: { step: 80 } }] });
  for (const i of [0, 1, 2]) add({ id: `item${i}`, type: 'text', parentId: 'list', order: i, properties: { text: `Item ${i}` } });
  add({ id: 'card', type: 'container', parentId: null, properties: { label: 'Card' } });
  add({ id: 'cardText', type: 'text', parentId: 'card', order: 0, properties: { text: 'Card text' }, animations: [{ timelineId: 'bad', trigger: 'load' }] });
  add({ id: 'cardUse', type: 'component', parentId: 'home', order: 2, properties: { component: 'card' } });
  return doc;
}
