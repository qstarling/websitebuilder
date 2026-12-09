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

  it('finds nothing in a sound site', () => {
    expect(getSiteReferenceIssues(setHeader(withNav(HOME, { label: 'Out', url: 'https://example.com' }), { component: 'card' }))).toEqual([]);
  });
});
