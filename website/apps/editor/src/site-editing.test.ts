import { getDocumentErrors, type SiteDocument } from '@portfolio-blog/document';
import { renderPageStill } from '@portfolio-blog/renderer';
import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import { createEditorActions } from './editor-actions';
import { createDocumentHistory } from './history';
import { createSelection } from './selection';
import {
  ADDRESS_OPTION,
  addAllPages,
  createHeaderComponent,
  editFooter,
  newNavItem,
  regionMode,
  siteNotes,
  targetFor,
  targetOptions,
  targetValue,
  unlinkedPages,
  withRegionComponent,
  withRegionMode,
} from './site-editing';
import { deleteComponent } from './components';
import { makeStarterDocument } from './starter-documents';

/** The sample with an About page, a blog listing and a component. */
function sampleSite(): SiteDocument {
  const doc = makeStarterDocument();
  return {
    ...doc,
    pages: { ...doc.pages, about: { id: 'about', route: '/about', title: 'About' } },
    nodes: { ...doc.nodes, card: { id: 'card', type: 'container', parentId: null, properties: { label: 'Card' } } },
    content: { posts: [], projects: [], postsListing: { route: '/blog', title: 'Journal' } },
  };
}

describe('the "Links to" select', () => {
  it('offers the pages by title, the listings that exist, then another address', () => {
    expect(targetOptions(sampleSite())).toEqual([
      { value: 'page:about', label: 'About' },
      { value: 'page:home', label: 'Home' },
      { value: 'listing:posts', label: 'Blog listing' },
      { value: ADDRESS_OPTION, label: 'Another address…' },
    ]);
  });

  it('maps each option to a target and back', () => {
    for (const target of [{ page: 'about' }, { listing: 'posts' as const }, { url: '/x' }]) {
      expect(targetFor(targetValue(target), { label: 'X', url: '/x' })).toEqual(target);
    }
    // Another address keeps the link's own address, or starts one.
    expect(targetFor(ADDRESS_OPTION)).toEqual({ url: 'https://' });
    expect(targetFor('listing:nonsense')).toEqual({ url: 'https://' });
  });
});

describe('adding links', () => {
  it('adds the first page or listing not linked yet, named after it, then an address', () => {
    let doc = sampleSite();
    expect(newNavItem(doc)).toEqual({ label: 'About', page: 'about' });
    doc = addAllPages(doc);
    expect(doc.site?.nav).toEqual([{ label: 'Home', page: 'home' }, { label: 'About', page: 'about' }]);
    expect(unlinkedPages(doc)).toEqual([]);
    expect(addAllPages(doc)).toBe(doc);
    expect(newNavItem(doc)).toEqual({ label: 'Journal', listing: 'posts' });
    const { postsListing: _listing, ...content } = doc.content!;
    expect(newNavItem({ ...doc, content })).toEqual({ label: 'Link', url: 'https://' });
  });

  it('cuts a title longer than a label may be to its first 80 characters, never half of one, so the link is added', () => {
    const emoji = `${'a'.repeat(79)}😀${'b'.repeat(20)}`;
    const doc = sampleSite();
    doc.pages = {
      ...doc.pages,
      about: { id: 'about', route: '/about', title: emoji },
      long: { id: 'long', route: '/long', title: 'c'.repeat(81) },
      exact: { id: 'exact', route: '/exact', title: 'd'.repeat(80) },
    };
    // The emoji is two UTF-16 units: kept whole as the 80th character.
    expect(newNavItem(doc)).toEqual({ label: `${'a'.repeat(79)}😀`, page: 'about' });
    const added = addAllPages(doc);
    expect(added.site?.nav?.map((item) => item.label)).toEqual(['Home', `${'a'.repeat(79)}😀`, 'c'.repeat(80), 'd'.repeat(80)]);
    expect(getDocumentErrors(added)).toEqual([]);
  });
});

describe('the header and footer', () => {
  it('switches between none, built in and a component, keeping the component it showed', () => {
    let doc = sampleSite();
    expect(regionMode(doc.site?.header)).toBe('built-in');
    doc = withRegionMode(doc, 'header', 'custom');
    expect(doc.site?.header).toEqual({ component: 'card' });
    expect(withRegionMode(doc, 'header', 'custom')).toBe(doc);
    expect(withRegionMode(doc, 'header', 'built-in').site?.header).toEqual({});
    expect(withRegionMode(doc, 'header', 'none').site?.header).toBeUndefined();
    expect(withRegionComponent(doc, 'footer', 'card').site?.footer).toEqual({ component: 'card' });
    // Without a component there is none to show.
    const { card: _card, ...nodes } = doc.nodes;
    const bare = { ...doc, nodes, site: { name: 'S' } };
    expect(withRegionMode(bare, 'footer', 'custom')).toBe(bare);
  });

  it('leaves empty footer text and an unrepeated navigation out', () => {
    const doc = editFooter(sampleSite(), { nav: true });
    expect(doc.site?.footer).toEqual({ text: '© Studio Sample', nav: true });
    expect(editFooter(editFooter(doc, { text: '' }), { nav: false }).site?.footer).toEqual({});
    expect(getDocumentErrors(doc)).toEqual([]);
  });

  it('makes a custom header from the built-in one: the name and the navigation in a row', () => {
    const made = createHeaderComponent(sampleSite());
    const doc = withRegionComponent(made.document, 'header', made.id);
    expect(getDocumentErrors(doc)).toEqual([]);
    const root = doc.nodes[made.id]!;
    expect(root).toMatchObject({ type: 'container', parentId: null, properties: { label: 'Site header' } });
    expect(root.flow).toEqual([{ breakpoint: expect.any(String), direction: 'row', justify: 'space-between', gap: 16 }]);
    const children = Object.values(doc.nodes).filter((node) => node.parentId === made.id);
    expect(children.map((node) => [node.type, node.properties])).toEqual([['heading', { text: 'Studio Sample', level: 2 }], ['nav', {}]]);
    const { html } = renderPageStill(doc, 'home');
    expect(html).toContain('<header class="pb-site-header" data-site-region="header"><div data-node-id="header');
    expect(html).toContain('>Studio Sample</h2>');
  });

  it('names the heading "Site name" when the site has none', () => {
    const made = createHeaderComponent({ ...sampleSite(), site: {} });
    const heading = Object.values(made.document.nodes).find((node) => node.parentId === made.id && node.type === 'heading');
    expect(heading?.properties?.text).toBe('Site name');
  });

  it('goes back to the built-in header when its component is deleted', () => {
    const doc = withRegionComponent(sampleSite(), 'header', 'card');
    expect(deleteComponent(doc, 'card').site?.header).toEqual({});
  });
});

describe('the Site tab’s notes', () => {
  it('says which links and components point nowhere, and that custom regions do not animate', () => {
    expect(siteNotes(sampleSite())).toEqual([]);
    const doc: SiteDocument = {
      ...sampleSite(),
      nodes: { ...sampleSite().nodes, menu: { id: 'menu', type: 'nav', parentId: 'home', properties: {} } },
      site: {
        nav: [{ label: 'Gone', page: 'gone' }, { label: 'Work', listing: 'projects' }],
        header: { component: 'missing' },
        footer: { component: 'card' },
      },
    };
    expect(siteNotes(doc)).toEqual([
      '“Gone” no longer exists; this link is left out.',
      '“Work” goes to a listing the site no longer has; this link is left out.',
      'The header’s component was deleted, so the site has no header. Pick another component, or show the built-in header.',
      'Animations in the header and footer do not play yet.',
    ]);
    expect(siteNotes({ ...doc, site: {} })).toEqual(['A navigation element has no links to show yet. Add some below.']);
  });

  it('notes a share image or icon that is gone, not an image, or an icon of the wrong size', () => {
    const assets = {
      wide: { id: 'wide', type: 'image' as const, url: 'https://x.test/w.png', width: 64, height: 16 },
      model: { id: 'model', type: 'model' as const, url: 'https://x.test/m.glb' },
    };
    expect(siteNotes({ ...sampleSite(), assets, site: { image: 'gone', favicon: 'model' } })).toEqual([
      'The share image is no longer in this site, so pages have none. Choose another image.',
      'The icon is not an image, so pages have none. Choose an image.',
    ]);
    expect(siteNotes({ ...sampleSite(), assets, site: { favicon: 'wide' } })).toEqual([
      'The icon is 64×16 px; browsers show a square one of at least 32×32 px best.',
    ]);
  });
});

describe('deleting a page', () => {
  it('removes its navigation links in the same undo step, and says so', () => {
    createRoot((dispose) => {
      const removed = vi.fn();
      const setStatus = vi.fn();
      const history = createDocumentHistory({ initial: addAllPages(sampleSite()), setStatus, changed: vi.fn(), busy: () => false, shown: vi.fn() });
      const selection = createSelection(history.document, vi.fn());
      const actions = createEditorActions({ document: history.document, selection, commit: history.commit, setStatus: vi.fn(), removed });
      selection.setActivePageId('about');
      actions.deleteActivePage();
      expect(setStatus).toHaveBeenLastCalledWith('Saving…');
      expect(history.document().pages.about).toBeUndefined();
      expect(history.document().site?.nav).toEqual([{ label: 'Home', page: 'home' }]);
      expect(history.history().past).toHaveLength(1);
      expect(removed).toHaveBeenCalledWith('Page “About” deleted (and its navigation link)');
      history.undo();
      expect(history.document().site?.nav).toHaveLength(2);
      expect(history.document().pages.about).toBeDefined();

      // A page no link goes to is deleted with the plain notice.
      const unlinked = { ...history.document(), pages: { ...history.document().pages, draft: { id: 'draft', route: '/draft', title: 'Draft' } } };
      history.commit(unlinked);
      selection.setActivePageId('draft');
      actions.deleteActivePage();
      expect(removed).toHaveBeenLastCalledWith('Page “Draft” deleted');
      dispose();
    });
  });
});
