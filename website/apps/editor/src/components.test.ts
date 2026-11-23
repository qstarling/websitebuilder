import { getDocumentErrors } from '@portfolio-blog/document';
import { MAX_RENDERED_NODES, renderedNodeCount } from '@portfolio-blog/renderer';
import { describe, expect, it } from 'vitest';
import { COMPONENT_VIEW_PAGE, componentView, insertInstance, nodeBudgetProblem } from './components';
import { nestedComponents } from './test-documents';

describe('the node budget (M4)', () => {
  const doc = nestedComponents(4);

  it('builds a valid document whose deepest component is over the budget', () => {
    expect(getDocumentErrors(doc)).toEqual([]);
    expect(renderedNodeCount(componentView(doc, 'c3'), COMPONENT_VIEW_PAGE)).toBeLessThan(MAX_RENDERED_NODES);
    expect(renderedNodeCount(componentView(doc, 'c4'), COMPONENT_VIEW_PAGE)).toBeGreaterThan(MAX_RENDERED_NODES);
  });

  it('refuses an insert that takes a page over the budget, and allows one that does not', () => {
    const big = insertInstance(doc, 'c4', 'home').document;
    expect(nodeBudgetProblem(doc, big)).toBe('the page "Home" would show more than 10,000 elements, the most a page can render.');
    expect(nodeBudgetProblem(doc, insertInstance(doc, 'c3', 'home').document)).toBeNull();
  });

  it('counts every page that uses the component the insert goes into', () => {
    // Home shows the holder: a c3 inside it is fine, a c4 inside it is not.
    const withHolder = insertInstance(doc, 'holder', 'home').document;
    expect(nodeBudgetProblem(withHolder, insertInstance(withHolder, 'c3', 'holder').document)).toBeNull();
    expect(nodeBudgetProblem(withHolder, insertInstance(withHolder, 'c4', 'holder').document)).toMatch(/^the page "Home" would show more than/);
  });

  it('leaves a page that was already over the budget to the renderer’s warning', () => {
    const over = insertInstance(doc, 'c4', 'home').document;
    expect(nodeBudgetProblem(over, insertInstance(over, 'c1', 'home').document)).toBeNull();
  });

  it('checks the component being edited, even where no page uses it', () => {
    // The holder is on no page, so only its own view on the canvas grows.
    const inHolder = insertInstance(doc, 'c4', 'holder').document;
    expect(nodeBudgetProblem(doc, inHolder)).toBeNull();
    expect(nodeBudgetProblem(doc, inHolder, 'holder')).toBe('this component would show more than 10,000 elements, the most a page can render.');
    expect(nodeBudgetProblem(doc, insertInstance(doc, 'c3', 'holder').document, 'holder')).toBeNull();
  });
});
