import { describe, expect, it } from 'vitest';
import { createRoot, createSignal } from 'solid-js';
import { createEmptyDocument, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { createFieldErrors } from './field-errors';
import { createInspectorEdits, layoutUnavailableNote, vectorUnavailableNote } from './inspector-state';

const image = (id: string): AssetRef => ({ id, type: 'image', url: `https://x.test/${id}.png`, width: 1200, height: 630 });

/** The page edits over a one-page document, committing straight into it. */
function pageEdits() {
  return createRoot(() => {
    const [document, setDocument] = createSignal<SiteDocument>({ ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } } });
    const commit = (next: SiteDocument) => (setDocument(next), true);
    const edits = createInspectorEdits({
      document,
      activePage: () => document().pages.home,
      selectedNode: () => null,
      selectedNodeId: () => null,
      frameWidth: () => 1200,
      fields: createFieldErrors(),
      commit,
      editField: (_field, next) => next !== null && commit(next),
    });
    return { document, edits };
  });
}

describe('page edits', () => {
  it('sets a page description, and removes it when it is emptied', () => {
    const { document, edits } = pageEdits();
    edits.updatePage('description', 'About me');
    expect(document().pages.home!.description).toBe('About me');
    edits.updatePage('description', '  ');
    expect('description' in document().pages.home!).toBe(false);
  });

  it('sets the share image with its asset, and removes the old one once nothing uses it', () => {
    const { document, edits } = pageEdits();
    edits.setPageImage(image('one'));
    expect(document().pages.home!.image).toBe('one');
    expect(Object.keys(document().assets)).toEqual(['one']);
    edits.setPageImage(image('two'));
    expect(Object.keys(document().assets)).toEqual(['two']);
    edits.setPageImage(undefined);
    expect('image' in document().pages.home!).toBe(false);
    expect(document().assets).toEqual({});
  });
});

describe('layoutUnavailableNote', () => {
  it('says whether the layout solver is loading, failed, or did not place the element', () => {
    expect(layoutUnavailableNote('loading')).toBe('Loading layout tools…');
    expect(layoutUnavailableNote('failed')).toMatch(/could not load.*Reload the page/);
    expect(layoutUnavailableNote('ready')).toBe('Not laid out on this page.');
  });
});

describe('vectorUnavailableNote', () => {
  it('says the vector tools are loading or failed, and that the fields still work', () => {
    expect(vectorUnavailableNote('loading')).toBe('Loading vector tools…');
    expect(vectorUnavailableNote('idle')).toBe('Loading vector tools…');
    expect(vectorUnavailableNote('failed')).toMatch(/could not load.*fields below still work/);
    expect(vectorUnavailableNote('ready')).toBe('');
  });
});
