import { createEmptyDocument, type Node, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import { activeBreakpoint, clearRects, flowAt, patchFlow, patchRect, rectAt, setFlowEnabled, setRect } from './layout-editing';

function docWith(node: Partial<Node>): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.box = { id: 'box', type: 'container', parentId: 'home', ...node };
  return doc;
}

describe('activeBreakpoint', () => {
  it('is the widest breakpoint at or below the width', () => {
    expect(activeBreakpoint(390).name).toBe('base');
    expect(activeBreakpoint(768).name).toBe('md');
    expect(activeBreakpoint(1100).name).toBe('lg');
    expect(activeBreakpoint(2000).name).toBe('xl');
  });
});

describe('rects', () => {
  const base = { breakpoint: 'base', x: 10, y: 20, width: 100, height: 50 };

  it('reads the rect in effect, mobile-first', () => {
    const node = docWith({ layout: [{ breakpoint: 'md', x: 1, y: 1, width: 1, height: 1 }, base] }).nodes.box!;
    expect(rectAt(node, 400)).toEqual(base);
    expect(rectAt(node, 800)?.breakpoint).toBe('md');
  });

  it('saves an edit at the breakpoint being previewed, leaving narrower ones alone', () => {
    const doc = patchRect(docWith({ layout: [base] }), 'box', 1100, { x: 300 });
    expect(doc.nodes.box!.layout).toEqual([base, { breakpoint: 'lg', x: 300, y: 20, width: 100, height: 50 }]);
    expect(rectAt(doc.nodes.box!, 400)).toEqual(base);
  });

  it('replaces the rect at a breakpoint and rounds to whole pixels', () => {
    const doc = setRect(docWith({ layout: [base] }), 'box', 'base', { x: 1.4, y: 2.6, width: 10.5, height: -3 });
    expect(doc.nodes.box!.layout).toEqual([{ breakpoint: 'base', x: 1, y: 3, width: 11, height: 0 }]);
  });

  it('does nothing for a node without a rect in effect, and clears rects', () => {
    const doc = docWith({ layout: [{ ...base, breakpoint: 'lg' }] });
    expect(patchRect(doc, 'box', 400, { x: 5 })).toBe(doc);
    expect(clearRects(doc, 'box').nodes.box).not.toHaveProperty('layout');
  });
});

describe('flow', () => {
  it('turns on as a column from base and off completely', () => {
    const on = setFlowEnabled(docWith({}), 'box', true);
    expect(on.nodes.box!.flow).toEqual([{ breakpoint: 'base', direction: 'column', gap: 16 }]);
    expect(setFlowEnabled(on, 'box', false).nodes.box).not.toHaveProperty('flow');
  });

  it('saves a change at the previewed breakpoint, starting from the rule in effect', () => {
    const on = setFlowEnabled(docWith({}), 'box', true);
    const row = patchFlow(on, 'box', 800, { direction: 'row' });
    expect(flowAt(row.nodes.box!, 800)).toEqual({ breakpoint: 'md', direction: 'row', gap: 16 });
    expect(flowAt(row.nodes.box!, 400)?.direction).toBe('column');
    const again = patchFlow(row, 'box', 900, { gap: 4 });
    expect(again.nodes.box!.flow).toHaveLength(2);
    expect(flowAt(again.nodes.box!, 800)).toEqual({ breakpoint: 'md', direction: 'row', gap: 4 });
  });
});
