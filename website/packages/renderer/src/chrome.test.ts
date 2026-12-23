import type { ContentItem, NavItem, Node, Site, SiteDocument, Timeline } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import {
  MAX_RENDERED_NODES,
  animationWarnings,
  renderContentItem,
  renderContentItemDocument,
  renderContentListing,
  renderHtmlDocument,
  renderPage,
  renderPageStill,
  renderTagIndex,
  renderTagPage,
  type RenderResult,
} from './index.js';
import { count, makeDoc, node } from './test/fixtures.js';

const post: ContentItem = { id: 'hello', route: '/blog/hello', title: 'Hello', body: 'Hi', tags: ['News'], publishedAt: '2024-05-01T10:00:00Z' };

/** A site with pages home, about and landing, a blog, `site`, and extra nodes. */
function siteDoc(site: Site | undefined, nodes: Node[] = []): SiteDocument {
  return makeDoc(nodes, {
    pages: {
      home: { id: 'home', route: '/', title: 'Home' },
      about: { id: 'about', route: '/about', title: 'About' },
      landing: { id: 'landing', route: '/landing', title: 'Landing', layout: 'bare' },
    },
    content: { posts: [post], projects: [], postsListing: { route: '/blog', title: 'Blog' } },
    ...(site === undefined ? {} : { site }),
  });
}

const HOME: NavItem = { label: 'Home', page: 'home' };
const ABOUT: NavItem = { label: 'About', page: 'about' };
const BLOG: NavItem = { label: 'Blog', listing: 'posts' };
const builtIn = (nav: NavItem[], name = 'Studio'): Site => ({ name, nav, header: {} });
const codes = (result: RenderResult) => result.warnings.map((warning) => warning.code);
const between = (html: string, open: string, close: string) => html.slice(html.indexOf(open), html.indexOf(close) + close.length);
const header = (html: string) => between(html, '<header class="pb-site-header"', '</header>');

/** The links of the first site navigation in `html`, with their aria-current. */
const currentOf = (html: string) =>
  [...header(html).matchAll(/<a href="([^"]*)"(?: aria-current="(\w+)")?>([^<]*)<\/a>/g)].map(([, , current, label]) => `${label}:${current ?? '-'}`);

describe('the site header and footer', () => {
  it('change nothing without a site', () => {
    const doc = siteDoc(undefined, [node('t', 'text', 'home', { properties: { text: 'Hi' } })]);
    expect(renderPage(doc, 'home')).toEqual(renderPage(doc, 'home', { chrome: 'off' }));
    expect(renderContentItem(doc, 'posts', 'hello')).toEqual(renderContentItem(doc, 'posts', 'hello', { chrome: 'off' }));
  });

  it('write the built-in header with the name and the navigation, and a skip link to main', () => {
    const { html } = renderPage(siteDoc(builtIn([HOME, ABOUT])), 'about');
    expect(html).toBe(
      '<a class="pb-skip" href="#pb-main">Skip to content</a>\n'
      + '<header class="pb-site-header" data-site-region="header"><div class="pb-site-bar"><a class="pb-site-name" href="/">Studio</a>'
      + '<nav class="pb-site-nav" aria-label="Site"><ul><li><a href="/">Home</a></li><li><a href="/about" aria-current="page">About</a></li></ul></nav>'
      + '</div></header>\n'
      + '<main id="pb-main" tabindex="-1" data-page-id="about" class="pb-page"></main>',
    );
  });

  it('leave out the name or the navigation when empty, and the header and skip link when both are', () => {
    expect(header(renderPage(siteDoc(builtIn([], 'Studio')), 'home').html)).toBe(
      '<header class="pb-site-header" data-site-region="header"><div class="pb-site-bar"><a class="pb-site-name" href="/">Studio</a></div></header>',
    );
    expect(header(renderPage(siteDoc(builtIn([HOME], '')), 'home').html)).toBe(
      '<header class="pb-site-header" data-site-region="header"><div class="pb-site-bar"><nav class="pb-site-nav" aria-label="Site"><ul><li><a href="/" aria-current="page">Home</a></li></ul></nav></div></header>',
    );
    const neither = renderPage(siteDoc(builtIn([], ' ')), 'home');
    expect(neither.html).toBe('<main data-page-id="home" class="pb-page"></main>');
    expect(neither.css).toBe(renderPage(siteDoc(undefined), 'home').css);
  });

  it('write the built-in footer with its text, and the navigation when asked', () => {
    const footer = (settings: Site['footer']) => renderPage(siteDoc({ nav: [HOME], footer: settings }), 'home').html;
    expect(footer({ text: '© Studio & co' })).toBe(
      '<main data-page-id="home" class="pb-page"></main>\n'
      + '<footer class="pb-site-footer" data-site-region="footer"><div class="pb-site-bar"><p class="pb-site-note">© Studio &amp; co</p></div></footer>',
    );
    expect(footer({ nav: true })).toContain(
      '<footer class="pb-site-footer" data-site-region="footer"><div class="pb-site-bar"><nav class="pb-site-nav" aria-label="Footer"><ul><li><a href="/" aria-current="page">Home</a></li></ul></nav></div></footer>',
    );
    expect(footer({})).toBe('<main data-page-id="home" class="pb-page"></main>');
  });

  it('mark the current page, the listing page, and the listing of a post, tag page or tag index', () => {
    const doc = siteDoc(builtIn([HOME, ABOUT, BLOG, { label: 'Top', url: '/About/' }, { label: 'Hash', url: '/about#team' }]));
    expect(currentOf(renderPage(doc, 'about').html)).toEqual(['Home:-', 'About:page', 'Blog:-', 'Top:page', 'Hash:-']);
    expect(currentOf(renderContentListing(doc, 'posts').html)).toEqual(['Home:-', 'About:-', 'Blog:page', 'Top:-', 'Hash:-']);
    for (const result of [renderContentItem(doc, 'posts', 'hello'), renderTagPage(doc, 'posts', 'news'), renderTagIndex(doc, 'posts')]) {
      expect(currentOf(result.html)).toEqual(['Home:-', 'About:-', 'Blog:true', 'Top:-', 'Hash:-']);
    }
    const urlHome = siteDoc(builtIn([{ label: 'Root', url: '/' }, { label: 'Other host', url: '//example.com/' }]));
    expect(currentOf(renderPage(urlHome, 'home').html)).toEqual(['Root:page', 'Other host:-']);
  });

  it('put the base path in front of the site links but not other addresses', () => {
    const doc = siteDoc(builtIn([ABOUT, BLOG, { label: 'Out', url: 'https://example.org/x' }, { label: 'Mail', url: 'mailto:a@b.c' }]));
    expect(header(renderPage(doc, 'home', { basePath: '/site' }).html)).toBe(
      '<header class="pb-site-header" data-site-region="header"><div class="pb-site-bar"><a class="pb-site-name" href="/site/">Studio</a>'
      + '<nav class="pb-site-nav" aria-label="Site"><ul><li><a href="/site/about">About</a></li><li><a href="/site/blog">Blog</a></li>'
      + '<li><a href="https://example.org/x">Out</a></li><li><a href="mailto:a@b.c">Mail</a></li></ul></nav></div></header>',
    );
  });

  it('leave out links with a disallowed address or a missing page or listing, with a warning', () => {
    const doc = siteDoc(builtIn([{ label: 'Evil', url: 'javascript:alert(1)' }, { label: 'Gone', page: 'gone' }, { label: 'Work', listing: 'projects' }, HOME]));
    const result = renderPage(doc, 'home');
    expect(currentOf(result.html)).toEqual(['Home:page']);
    expect(result.warnings).toEqual([
      { code: 'invalid-url', message: 'Navigation link "Evil" uses a disallowed address; it was left out.', site: true },
      { code: 'missing-page', message: 'Navigation link "Gone" goes to page "gone", which does not exist; it was left out.', site: true },
      { code: 'missing-page', message: 'Navigation link "Work" goes to the projects listing, which does not exist; it was left out.', site: true },
    ]);
  });

  it('report each bad link once, though the header and footer both show the navigation', () => {
    const doc = siteDoc({ nav: [{ label: 'Gone', page: 'gone' }, { label: '' } as NavItem, { label: 'Nowhere' } as NavItem, { label: 'Blank', url: ' ' }], header: {}, footer: { nav: true } });
    expect(renderPage(doc, 'home').warnings.map((warning) => warning.message)).toEqual([
      'Navigation link "Gone" goes to page "gone", which does not exist; it was left out.',
      'A navigation link without a label was left out.',
      'Navigation link "Nowhere" has nowhere to go; it was left out.',
      'Navigation link "Blank" has no address; it was left out.',
    ]);
  });

  it('are left out of a bare page, and of every page with chrome off', () => {
    const doc = siteDoc(builtIn([HOME]));
    expect(renderPage(doc, 'landing').html).toBe('<main data-page-id="landing" class="pb-page"></main>');
    expect(renderPage(doc, 'home', { chrome: 'off' })).toEqual(renderPage(siteDoc(undefined), 'home'));
  });

  it('are inert in the editor, with no skip link', () => {
    const { html } = renderPageStill(siteDoc({ ...builtIn([HOME]), footer: { text: 'x' } }), 'home', { chrome: 'inert' });
    expect(html).toBe(
      '<header class="pb-site-header" data-site-region="header" inert="" data-pb-chrome=""><div class="pb-site-bar"><a class="pb-site-name" href="/">Studio</a>'
      + '<nav class="pb-site-nav" aria-label="Site"><ul><li><a href="/" aria-current="page">Home</a></li></ul></nav></div></header>\n'
      + '<main data-page-id="home" class="pb-page"></main>\n'
      + '<footer class="pb-site-footer" data-site-region="footer" inert="" data-pb-chrome=""><div class="pb-site-bar"><p class="pb-site-note">x</p></div></footer>',
    );
  });

  it('write their CSS once, after the base rules, only with a region', () => {
    const { css } = renderPage(siteDoc(builtIn([HOME])), 'home');
    expect(count(css, '.pb-site-bar {')).toBe(1);
    expect(css.indexOf('.pb-skip')).toBeGreaterThan(css.indexOf('box-sizing'));
    expect(css).toContain('a[aria-current] { text-decoration: underline;');
  });
});

describe('a component as the header or footer', () => {
  const logo = (extra: Partial<Node> = {}) => node('logo', 'container', null, { properties: { label: 'Logo' }, style: { padding: 'md' }, ...extra });
  const mark = node('mark', 'heading', 'logo', { properties: { text: 'S', level: 2 } });

  it('renders through the instance path, its own layout ignored', () => {
    const doc = siteDoc({ header: { component: 'logo' } }, [logo({ layout: [{ breakpoint: 'base', x: 1, y: 2, width: 3, height: 4 }] }), mark]);
    const result = renderPage(doc, 'home');
    expect(header(result.html)).toBe(
      '<header class="pb-site-header" data-site-region="header"><div data-node-id="logo" class="pb-node pb-container"><h2 data-node-id="mark" class="pb-node pb-heading">S</h2></div></header>',
    );
    expect(result.css).toContain('[data-node-id="logo"] { padding: var(--space-md); }');
    expect(result.css).not.toContain('left: 1px');
    expect(result.warnings).toEqual([]);
  });

  it('writes its CSS once when the page shows it too', () => {
    const doc = siteDoc({ header: { component: 'logo' }, footer: { component: 'logo' } }, [logo(), mark, node('inst', 'component', 'home', { properties: { component: 'logo' } })]);
    const result = renderPage(doc, 'home');
    expect(count(result.html, 'data-node-id="mark"')).toBe(3);
    expect(count(result.css, '[data-node-id="logo"] {')).toBe(1);
  });

  it('is left out with a warning when it is missing or not a component', () => {
    for (const component of ['gone', 'mark']) {
      const result = renderPage(siteDoc({ header: { component } }, [logo(), mark]), 'home');
      expect(result.html).toBe('<main data-page-id="home" class="pb-page"></main>');
      expect(codes(result)).toEqual(['missing-component']);
    }
  });

  it('gives its warnings as the site\'s when the page shows it too, and the page gives its own', () => {
    const doc = siteDoc({ header: { component: 'logo' } }, [logo(), node('gone', 'component', 'logo', { properties: { component: 'missing' } })]);
    const message = 'Component "missing" does not exist; the instance is empty.';
    const site = { code: 'missing-component', message, nodeId: 'gone', site: true };
    expect(renderPage(doc, 'home').warnings).toEqual([site]);
    doc.nodes.inst = node('inst', 'component', 'home', { properties: { component: 'logo' } });
    const both = renderPage(doc, 'home');
    expect(both.warnings).toEqual([{ code: 'missing-component', message, nodeId: 'gone' }, site]);
    // Its CSS is still written once.
    expect(count(both.css, '[data-node-id="logo"] {')).toBe(1);
  });

  it('stops at a component that contains itself', () => {
    const doc = siteDoc({ header: { component: 'logo' } }, [logo(), node('self', 'component', 'logo', { properties: { component: 'logo' } })]);
    expect(codes(renderPage(doc, 'home'))).toEqual(['cycle']);
    // A warning from inside the header is about the site, like the header's own.
    expect(renderPage(doc, 'home').warnings.every((warning) => warning.site === true)).toBe(true);
  });

  it('does not play its animations, and says so once per region', () => {
    const doc = siteDoc({ header: { component: 'logo' }, footer: { component: 'logo' } }, [logo(), node('mark', 'heading', 'logo', { animations: [{ timelineId: 'fade', trigger: 'load' }] })]);
    doc.animations = { fade: { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: { opacity: 0 } }, { time: 1, properties: { opacity: 1 } }] } };
    const result = renderPage(doc, 'home');
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      'Animations in the site header and footer do not play yet (the header has some).',
      'Animations in the site header and footer do not play yet (the footer has some).',
    ]);
    expect(result.css).not.toContain('@keyframes');
    expect(result.html).not.toContain('data-pb-in-view');
  });

  it('looks for animations as it renders: not under a leaf root, and through a root that is an instance', () => {
    const playing = node('mark', 'heading', 'logo', { animations: [{ timelineId: 'nope', trigger: 'load' }] });
    const locked = siteDoc({ header: { component: 'logo' } }, [logo({ type: 'locked' }), playing]);
    expect(codes(renderPage(locked, 'home'))).not.toContain('invalid-animation');
    expect(animationWarnings(locked, 'logo', 'mark')).toEqual([]);
    const brand = node('brand', 'component', null, { properties: { component: 'logo' } });
    expect(renderPage(siteDoc({ header: { component: 'brand' } }, [logo(), playing, brand]), 'home').warnings.map((warning) => warning.message)).toEqual([
      'Animations in the site header and footer do not play yet (the header has some).',
    ]);
  });

  it('keeps the page\'s animations to main, so its copy of a component the page animates is not held still', () => {
    const fade: Timeline = { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: { opacity: 0 } }, { time: 1, properties: { opacity: 1 } }] };
    const card = [
      logo(),
      node('mark', 'heading', 'logo', {
        properties: { text: 'S', level: 2 },
        animations: [
          { timelineId: 'fade', trigger: 'in-view' },
          { timelineId: 'fade', trigger: 'hover', triggerNodeId: 'btn' },
          { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'view', range: 'entry' } },
        ],
      }),
      node('btn', 'button', 'logo', { order: 1, properties: { text: 'Go' } }),
      node('inst', 'component', 'home', { properties: { component: 'logo' } }),
      node('note', 'text', 'home', { order: 1, properties: { text: 'x' }, animations: [{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'fade', trigger: 'hover', triggerNodeId: 'inst' }] }),
    ];
    const doc = siteDoc({ header: { component: 'logo' } }, card);
    doc.animations = { fade };
    const result = renderPage(doc, 'home');
    // Only the page's copy is marked for the script; the header's has the same ids but plays nothing.
    expect(count(result.html, 'data-pb-in-view')).toBe(1);
    expect(between(result.html, '<main', '</main>')).toContain('data-pb-in-view');
    const main = 'main[data-page-id="home"]';
    const rules = result.css.slice(result.css.indexOf('@media screen and (prefers-reduced-motion')).split('\n').filter((line) => line.includes('{ --pb-') || line.includes('{ animation'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toContain(`${main} [data-node-id=`);
    expect(result.css).toContain(`  ${main} [data-node-id="note"] { --pb-m1: none; animation: pb-anim-fade 600ms ease 0ms 1 both, var(--pb-m1); }`);
    expect(result.css).toContain(`  .pb-in-view-ready ${main} [data-node-id="mark"] { --pb-m0: pb-anim-fade 600ms ease 0ms 1 both paused; }`);
    expect(result.css).toContain(`  .pb-in-view-ready ${main} [data-node-id="mark"].pb-in-view { --pb-m0: pb-anim-fade 600ms ease 0ms 1 both; }`);
    expect(result.css).toContain(`    ${main} [data-node-id="logo"]:has([data-node-id="btn"]:hover) [data-node-id="mark"] { --pb-m1:`);
    expect(result.css).toContain(`    :root:has(${main} [data-node-id="inst"]:hover) ${main} [data-node-id="note"] { --pb-m1:`);
    expect(result.css).toContain(`    ${main} [data-node-id="mark"] { --pb-m2: pb-anim-fade_n3 600ms ease 0ms 1 both; animation-timeline: auto, auto, view();`);

    // Without a header or footer (no site, or a bare page) the rules are as they were, unscoped.
    for (const [site, page] of [[undefined, 'home'], [{ header: { component: 'logo' } }, 'landing']] as const) {
      const plain = siteDoc(site, card.map((each) => (each.parentId === 'home' ? { ...each, parentId: page } : each)));
      plain.animations = { fade };
      const css = renderPage(plain, page).css;
      expect(css).not.toContain('main[');
      expect(css).toContain('  .pb-in-view-ready [data-node-id="mark"] { --pb-m0: pb-anim-fade 600ms ease 0ms 1 both paused; }');
    }
  });

  it('has a node budget of its own', () => {
    const many = Array.from({ length: MAX_RENDERED_NODES }, (_, i) => node(`n${i}`, 'text', 'home', { order: i }));
    const result = renderPage(siteDoc({ header: { component: 'logo' } }, [...many, logo(), mark]), 'home');
    expect(codes(result)).toEqual([]);
    expect(header(result.html)).toContain('data-node-id="mark"');
    expect(result.html).toContain('data-node-id="n9999"');
  });

  it('boots a 3D scene in the header on content pages too', () => {
    const doc = siteDoc({ header: { component: 'logo' } }, [logo(), node('m', 'model3d', 'logo', { properties: { sceneId: 's', label: 'Chair' } })]);
    doc.assets = { chair: { id: 'chair', type: 'model', url: 'https://a.example/chair.0123456789ab.glb', model: { file: 'chair.0123456789ab.glb', bytes: 1, sha256: '0123456789ab'.padEnd(64, '0'), triangles: 1, vertices: 3, textures: 0, bounds: { min: [0, 0, 0], max: [1, 1, 1] }, extensions: [] } } };
    doc.scenes = { s: { id: 's', modelAssetId: 'chair', camera: { type: 'perspective' } } };
    const item = renderContentItemDocument(doc, 'posts', 'hello', { sceneBootScript: '/assets/scene-boot.0123456789ab.js' });
    expect(item.scenes).toBe(true);
    expect(item.html).toContain('<script type="module" src="/assets/scene-boot.0123456789ab.js"></script>');
    expect(item.html).toContain('.pb-scene-stage');
    expect(renderHtmlDocument(doc, 'home', { sceneBootScript: '/b.js' }).html).toContain('<script type="module" src="/b.js"></script>');
  });

  it('boots a locked block in the header on content pages too', () => {
    const lock = { v: 1, game: 'tictactoe', mode: 'recall', start: '.........:x', secret: 'none', kdf: { alg: 'PBKDF2-SHA256', iter: 100000 }, salt: 'A'.repeat(22), plies: 1, content: { iv: 'B'.repeat(16), ct: 'CT' } };
    const doc = siteDoc({ header: { component: 'logo' } }, [logo(), node('l', 'locked', 'logo', { properties: { label: 'Members', lock } })]);
    const item = renderContentItemDocument(doc, 'posts', 'hello', { lockBootScript: '/assets/puzzle-boot.0123456789ab.js', sceneBootScript: '/s.js' });
    expect(item.locks).toBe(true);
    expect(item.html).toContain('<script type="module" src="/assets/puzzle-boot.0123456789ab.js"></script>');
    expect(item.html).not.toContain('/s.js');
    expect(item.html).toContain('.pb-lock-label');
  });
});

describe('the nav node', () => {
  const doc = (nav: NavItem[], nodes: Node[]) => siteDoc({ nav }, nodes);

  it('shows the site navigation in a page, labelled', () => {
    const result = renderPage(doc([HOME, ABOUT], [node('menu', 'nav', 'home', { properties: { label: 'Sections' } })]), 'home');
    expect(result.html).toBe(
      '<main data-page-id="home" class="pb-page"><nav data-node-id="menu" class="pb-node pb-nav" aria-label="Sections"><ul class="pb-nav-list">'
      + '<li><a href="/" aria-current="page">Home</a></li><li><a href="/about">About</a></li></ul></nav></main>',
    );
    expect(result.css).toContain(':where(.pb-site-nav, .pb-nav) ul { display: flex;');
  });

  it('shows it in a component, named "Main" by default, apart from the header\'s "Site"', () => {
    const nodes = [node('bar', 'container', null), node('menu', 'nav', 'bar'), node('inst', 'component', 'about', { properties: { component: 'bar' } })];
    expect(renderPage(doc([ABOUT], nodes), 'about').html).toContain('<nav data-node-id="menu" class="pb-node pb-nav" aria-label="Main"><ul class="pb-nav-list"><li><a href="/about" aria-current="page">About</a></li></ul></nav>');
  });

  it('is named "Footer" by default in the footer, and keeps a label of its own', () => {
    const nodes = [node('bar', 'container', null), node('menu', 'nav', 'bar'), node('inst', 'component', 'about', { properties: { component: 'bar' } })];
    const { html } = renderPage(doc([ABOUT], nodes), 'about');
    const footed = renderPage(siteDoc({ nav: [ABOUT], header: { component: 'bar' }, footer: { component: 'bar' } }, nodes), 'about').html;
    expect(between(footed, '<header', '</header>')).toContain('aria-label="Main"');
    expect(between(footed, '<main', '</main>')).toContain('aria-label="Main"');
    expect(between(footed, '<footer', '</footer>')).toContain('<nav data-node-id="menu" class="pb-node pb-nav" aria-label="Footer">');
    expect(html).not.toContain('aria-label="Footer"');
    const labelled = nodes.map((n) => (n.id === 'menu' ? { ...n, properties: { label: 'More' } } : n));
    expect(between(renderPage(siteDoc({ nav: [ABOUT], footer: { component: 'bar' } }, labelled), 'about').html, '<footer', '</footer>')).toContain('aria-label="More"');
  });

  it('shows its links as text inside a link block, with a warning', () => {
    const nodes = [node('card', 'interactive', 'home', { properties: { kind: 'link', href: '/about' } }), node('menu', 'nav', 'card')];
    const result = renderPage(doc([HOME, ABOUT], nodes), 'home');
    expect(result.html).toContain('<nav data-node-id="menu" class="pb-node pb-nav" aria-label="Main"><ul class="pb-nav-list"><li><span>Home</span></li><li><span>About</span></li></ul></nav>');
    expect(count(result.html, '<a ')).toBe(1);
    expect(result.warnings).toEqual([
      { code: 'nested-link', message: 'A navigation inside a link block cannot have links of its own; they were rendered as text.', nodeId: 'menu' },
    ]);
  });

  it('is empty, with a warning, while the navigation has no links', () => {
    const result = renderPage(doc([], [node('menu', 'nav', 'home')]), 'home');
    expect(result.html).toContain('<nav data-node-id="menu" class="pb-node pb-nav" aria-label="Main"></nav>');
    expect(result.warnings).toEqual([{ code: 'invalid-node', message: 'The navigation has no links yet.', nodeId: 'menu', site: true }]);
  });
});

describe('chrome on content pages', () => {
  const doc = siteDoc({ ...builtIn([BLOG]), footer: { text: 'f' } });

  it.each([
    ['an item', () => renderContentItem(doc, 'posts', 'hello'), 'data-content-id="hello"'],
    ['a listing', () => renderContentListing(doc, 'posts'), 'data-listing="posts"><div class="pb-content pb-listing">'],
    ['a tag page', () => renderTagPage(doc, 'posts', 'news'), 'data-tag="news"'],
    ['the tag index', () => renderTagIndex(doc, 'posts'), 'data-tags=""'],
  ])('wraps %s', (_, render, marker) => {
    const { html, css } = render();
    expect(html.startsWith('<a class="pb-skip" href="#pb-main">Skip to content</a>\n<header class="pb-site-header"')).toBe(true);
    expect(html).toMatch(/\n<main id="pb-main" tabindex="-1" class="pb-page"/);
    expect(html).toContain(marker);
    expect(html.endsWith('<footer class="pb-site-footer" data-site-region="footer"><div class="pb-site-bar"><p class="pb-site-note">f</p></div></footer>')).toBe(true);
    expect(count(css, '.pb-site-bar {')).toBe(1);
    expect(css).toContain(':where(#pb-main):focus { outline: none; }');
  });
});

describe('chrome output', () => {
  it('is deterministic', () => {
    const doc = siteDoc({ ...builtIn([HOME, ABOUT, BLOG]), footer: { component: 'bar', text: 'x' } }, [node('bar', 'container', null), node('menu', 'nav', 'bar')]);
    expect(renderPage(doc, 'home')).toEqual(renderPage(structuredClone(doc), 'home'));
  });
});
