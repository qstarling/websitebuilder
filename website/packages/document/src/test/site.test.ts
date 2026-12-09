import { describe, expect, it } from 'vitest';
import {
  addNavItem,
  createAndValidateDocument,
  createEmptyDocument,
  getSite,
  getSiteReferenceIssues,
  isSiteComponent,
  moveNavItem,
  navTargets,
  removeNavItem,
  setFooter,
  setHeader,
  setSiteField,
  setSiteName,
  updateNavItem,
  validateDocument,
  withoutPageInNav,
  withoutSiteComponent,
  type NavItem,
  type SiteDocument,
} from '../index';

const doc = (): SiteDocument => ({
  ...createEmptyDocument(),
  pages: {
    home: { id: 'home', route: '/', title: 'Home' },
    about: { id: 'about', route: '/about', title: 'About' },
    untitled: { id: 'untitled', route: '/zz', title: '' },
  },
  nodes: {
    card: { id: 'card', type: 'container', parentId: null },
    placed: { id: 'placed', type: 'text', parentId: 'home' },
  },
});

const HOME: NavItem = { label: 'Home', page: 'home' };
const ABOUT: NavItem = { label: 'About', page: 'about' };
const BLOG: NavItem = { label: 'Blog', listing: 'posts' };
const withNav = (...items: NavItem[]) => items.reduce((acc, item) => addNavItem(acc, item), doc());

describe('site settings', () => {
  it('are empty, and absent from the document, until something is set', () => {
    expect(getSite(doc())).toEqual({});
    expect('site' in setSiteName(doc(), '')).toBe(false);
    expect('site' in setHeader(doc(), undefined)).toBe(false);
  });

  it('remove an empty site object once its last setting is cleared', () => {
    const named = setSiteName(doc(), 'Studio');
    expect(named.site).toEqual({ name: 'Studio' });
    expect('site' in setSiteName(named, '')).toBe(false);
    expect('site' in removeNavItem(addNavItem(doc(), HOME), 0)).toBe(false);
  });

  it('keep a built-in header and footer, which are empty objects', () => {
    const chrome = setFooter(setHeader(doc(), {}), { text: '© Me' });
    expect(chrome.site).toEqual({ header: {}, footer: { text: '© Me' } });
    expect(validateDocument(chrome)).toBe(true);
    expect(setFooter(chrome, undefined).site).toEqual({ header: {} });
  });

  it('never change the document they are given', () => {
    const before = withNav(HOME);
    const copy = structuredClone(before);
    setSiteName(updateNavItem(moveNavItem(addNavItem(before, ABOUT), 0, 1), 0, { label: 'x' }), 'n');
    expect(before).toEqual(copy);
  });

  it('survive createAndValidateDocument', () => {
    const named = setHeader(setSiteName(doc(), 'Studio'), {});
    expect(createAndValidateDocument(named)?.site).toEqual({ name: 'Studio', header: {} });
  });
});

describe('navigation links', () => {
  it('are added at the end or at an index', () => {
    expect(addNavItem(withNav(HOME), ABOUT, 0).site?.nav).toEqual([ABOUT, HOME]);
    expect(withNav(HOME, ABOUT).site?.nav).toEqual([HOME, ABOUT]);
  });

  it('change label without losing their target, and setting a target clears the others', () => {
    const relabelled = updateNavItem(withNav(HOME), 0, { label: 'Start' });
    expect(relabelled.site?.nav).toEqual([{ label: 'Start', page: 'home' }]);
    expect(updateNavItem(relabelled, 0, { url: 'https://example.com' }).site?.nav).toEqual([{ label: 'Start', url: 'https://example.com' }]);
    expect(updateNavItem(relabelled, 0, { listing: 'posts' }).site?.nav).toEqual([{ label: 'Start', listing: 'posts' }]);
  });

  it('move, and ignore moves and edits out of range', () => {
    const nav = withNav(HOME, ABOUT, BLOG);
    expect(moveNavItem(nav, 2, 0).site?.nav).toEqual([BLOG, HOME, ABOUT]);
    expect(moveNavItem(nav, 0, 1).site?.nav).toEqual([ABOUT, HOME, BLOG]);
    for (const [from, to] of [[0, 3], [-1, 0], [1, 1]] as const) expect(moveNavItem(nav, from, to)).toBe(nav);
    expect(updateNavItem(nav, 3, { label: 'x' })).toBe(nav);
    expect(removeNavItem(nav, 3)).toBe(nav);
    expect(removeNavItem(nav, 1).site?.nav).toEqual([HOME, BLOG]);
  });

  it('offer pages by title, then the listings that exist', () => {
    const withListing: SiteDocument = { ...doc(), content: { posts: [], projects: [], postsListing: { route: '/blog', title: 'Blog' } } };
    expect(navTargets(withListing)).toEqual([
      { label: '/zz', target: { page: 'untitled' } },
      { label: 'About', target: { page: 'about' } },
      { label: 'Home', target: { page: 'home' } },
      { label: 'Blog listing', target: { listing: 'posts' } },
    ]);
  });

  it('to a deleted page are removed', () => {
    const nav = withNav(HOME, ABOUT, HOME);
    expect(withoutPageInNav(nav, 'home').site?.nav).toEqual([ABOUT]);
    expect(withoutPageInNav(nav, 'other')).toBe(nav);
    expect(withoutPageInNav(doc(), 'home')).toEqual(doc());
  });
});

describe('header and footer components', () => {
  it('are detached nodes', () => {
    expect(isSiteComponent(doc(), 'card')).toBe(true);
    expect(isSiteComponent(doc(), 'placed')).toBe(false);
    expect(isSiteComponent(doc(), 'constructor')).toBe(false);
  });

  it('revert to the built-in header or footer when the component is deleted', () => {
    const custom = setFooter(setHeader(doc(), { component: 'card' }), { component: 'card', text: 'x' });
    expect(withoutSiteComponent(custom, 'card').site).toEqual({ header: {}, footer: { text: 'x' } });
    expect(withoutSiteComponent(custom, 'other')).toBe(custom);
  });
});

describe('setSiteField', () => {
  it('sets and removes the description, share image and icon, leaving no empty site', () => {
    const set = setSiteField(setSiteField(setSiteField(doc(), 'description', 'Ferns'), 'image', 'img-1'), 'favicon', 'img-2');
    expect(getSite(set)).toEqual({ description: 'Ferns', image: 'img-1', favicon: 'img-2' });
    expect(validateDocument(set)).toBe(true);
    const cleared = setSiteField(setSiteField(setSiteField(set, 'description', ''), 'image', undefined), 'favicon', undefined);
    expect(cleared).not.toHaveProperty('site');
  });
});

describe('getSiteReferenceIssues', () => {
  it('finds links to missing pages and listings, and missing or placed components', () => {
    let broken = withNav(HOME, { label: 'Gone', page: 'gone' }, BLOG, { label: 'Proto', page: '__proto__' });
    broken = setFooter(setHeader(broken, { component: 'placed' }), { component: 'gone' });
    expect(getSiteReferenceIssues(broken)).toEqual([
      { kind: 'missing-page', index: 1, label: 'Gone' },
      { kind: 'missing-listing', index: 2, label: 'Blog' },
      { kind: 'missing-page', index: 3, label: 'Proto' },
      { kind: 'missing-component', region: 'header', component: 'placed' },
      { kind: 'missing-component', region: 'footer', component: 'gone' },
    ]);
  });

  it('finds nav nodes with nothing to show, only while the navigation is empty', () => {
    const withNode: SiteDocument = { ...doc(), nodes: { ...doc().nodes, menu: { id: 'menu', type: 'nav', parentId: 'home' } } };
    expect(getSiteReferenceIssues(withNode)).toEqual([{ kind: 'empty-nav', nodeId: 'menu' }]);
    expect(getSiteReferenceIssues(addNavItem(withNode, HOME))).toEqual([]);
  });

  it('finds a share image or icon that is missing or not an image, and an icon that is not square or under 32 px', () => {
    const image = (id: string, width?: number, height?: number) => ({ id, type: 'image' as const, url: `https://cdn.example/${id}.png`, width, height });
    const assets = {
      wide: image('wide', 64, 32),
      tiny: image('tiny', 16, 16),
      model: { id: 'model', type: 'model' as const, url: 'https://cdn.example/m.glb' },
      fine: image('fine', 512, 512),
      unsized: image('unsized'),
    };
    const issues = (site: { image?: string; favicon?: string }) =>
      getSiteReferenceIssues(setSiteField(setSiteField({ ...doc(), assets }, 'image', site.image), 'favicon', site.favicon));
    expect(issues({ image: 'gone', favicon: 'model' })).toEqual([
      { kind: 'missing-image', field: 'image', assetId: 'gone' },
      { kind: 'not-an-image', field: 'favicon', assetId: 'model' },
    ]);
    expect(issues({ image: 'model', favicon: 'gone' })).toEqual([
      { kind: 'not-an-image', field: 'image', assetId: 'model' },
      { kind: 'missing-image', field: 'favicon', assetId: 'gone' },
    ]);
    expect(issues({ favicon: 'wide' })).toEqual([{ kind: 'favicon-size', width: 64, height: 32 }]);
    expect(issues({ favicon: 'tiny' })).toEqual([{ kind: 'favicon-size', width: 16, height: 16 }]);
    // A share image may have any shape; an icon of unknown size is not second-guessed.
    expect(issues({ image: 'wide', favicon: 'fine' })).toEqual([]);
    expect(issues({ favicon: 'unsized' })).toEqual([]);
    expect(issues({ favicon: '__proto__' })).toEqual([{ kind: 'missing-image', field: 'favicon', assetId: '__proto__' }]);
  });

  it('finds nothing in a sound site', () => {
    expect(getSiteReferenceIssues(setHeader(withNav(HOME, { label: 'Out', url: 'https://example.com' }), { component: 'card' }))).toEqual([]);
  });
});
