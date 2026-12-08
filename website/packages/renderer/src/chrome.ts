/**
 * The site header and footer (`SiteDocument.site`) around every page, post, listing and tag page: built in (the site's
 * name and navigation, or a line of text) or a component. Pages with `layout: 'bare'` have none.
 *
 * ```html
 * <a class="pb-skip" href="#pb-main">Skip to content</a>
 * <header class="pb-site-header" data-site-region="header">…</header>
 * <main id="pb-main" …>…</main>
 * <footer class="pb-site-footer" data-site-region="footer">…</footer>
 * ```
 */

import { isRecord } from '@portfolio-blog/document/helpers';
import { escapeHtml, tag, withBasePath } from './escape.js';
import { navItems, navLinks, type NavContext, type NavLink } from './site-nav.js';

/**
 * How the header and footer render: `on` (published pages), `inert` (the editor's canvas and previews: shown, but out
 * of the way of clicks and focus, with no skip link) or `off` (not at all).
 */
export type ChromeMode = 'on' | 'inert' | 'off';

export interface ChromeContext extends NavContext {
  /** The selector the page's CSS is scoped to (`RenderOptions.rootSelector`). */
  root: string;
  chrome: ChromeMode;
  /** Renders a component (a detached node) in place; null when there is no component by that id. */
  component(id: string): { html: string; animated: boolean } | null;
}

export interface Chrome {
  /** The skip link and the header, with the newline after them; empty without a header. */
  before: string;
  /** The footer, after a newline; empty without one. */
  after: string;
  /** Set when there is a skip link, so `<main>` must carry its target, `id="pb-main"` (with `tabindex="-1"`). */
  skip: boolean;
}

const NONE: Chrome = { before: '', after: '', skip: false };

const SKIP_LINK = '<a class="pb-skip" href="#pb-main">Skip to content</a>';

type Region = 'header' | 'footer';

/** The site's navigation as a `<nav>` named `label`, or nothing without links. */
function siteNav(links: readonly NavLink[], label: string): string {
  return links.length === 0 ? '' : tag('nav', { class: 'pb-site-nav', 'aria-label': label }, tag('ul', {}, navItems(links)));
}

const bar = (inner: string) => (inner === '' ? '' : tag('div', { class: 'pb-site-bar' }, inner));

const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : '');

function builtInHeader(site: Record<string, unknown>, links: () => NavLink[], ctx: ChromeContext): string {
  const name = text(site.name);
  const home = name === '' ? '' : tag('a', { class: 'pb-site-name', href: withBasePath('/', ctx.basePath) }, escapeHtml(name));
  return bar(home + siteNav(links(), 'Site'));
}

function builtInFooter(footer: Record<string, unknown>, links: () => NavLink[]): string {
  const note = text(footer.text);
  return bar((note === '' ? '' : tag('p', { class: 'pb-site-note' }, escapeHtml(note))) + (footer.nav === true ? siteNav(links(), 'Footer') : ''));
}

function componentRegion(region: Region, id: string, ctx: ChromeContext): string {
  const rendered = ctx.component(id);
  if (rendered === null) {
    ctx.warn({
      code: 'missing-component',
      message: `The site ${region} shows component "${id}", which does not exist or is not a component (a detached node); the ${region} was left out.`,
    });
    return '';
  }
  if (rendered.animated) ctx.warn({ code: 'invalid-animation', message: `Animations in the site header and footer do not play yet (the ${region} has some).` });
  return rendered.html;
}

/** A region's element around `inner`, or nothing when `inner` is empty. */
function region(name: Region, inner: string, inert: boolean): string {
  if (inner === '') return '';
  const marks = inert ? { inert: '', 'data-pb-chrome': '' } : {};
  return tag(name, { class: `pb-site-${name}`, 'data-site-region': name, ...marks }, inner);
}

/** The header or footer as `settings` describe it: absent, a component, or built in. */
function renderRegion(name: Region, settings: unknown, site: Record<string, unknown>, links: () => NavLink[], ctx: ChromeContext): string {
  if (!isRecord(settings)) return '';
  if (typeof settings.component === 'string') return region(name, componentRegion(name, settings.component, ctx), ctx.chrome === 'inert');
  const inner = name === 'header' ? builtInHeader(site, links, ctx) : builtInFooter(settings, links);
  return region(name, inner, ctx.chrome === 'inert');
}

/** `fn`, called at most once. */
function once<T>(fn: () => T): () => T {
  let value: { result: T } | undefined;
  return () => (value ??= { result: fn() }).result;
}

/**
 * The site header and footer for a page with layout `layout` (pass undefined for posts, listings and tag pages). Empty
 * when `chrome` is `off`, the document has no `site`, or the layout is `bare`. A link that cannot be resolved or a
 * missing component is left out with a warning.
 */
export function renderChrome(ctx: ChromeContext, layout: unknown): Chrome {
  const site = ctx.doc.site;
  if (ctx.chrome === 'off' || !isRecord(site) || layout === 'bare') return NONE;
  // Resolved once, and only when a built-in region shows them, so each problem is reported once.
  const links = once(() => navLinks(ctx));
  const header = renderRegion('header', site.header, site, links, ctx);
  const footer = renderRegion('footer', site.footer, site, links, ctx);
  const skip = header !== '' && ctx.chrome === 'on';
  return { before: header === '' ? '' : `${skip ? `${SKIP_LINK}\n` : ''}${header}\n`, after: footer === '' ? '' : `\n${footer}`, skip };
}

/**
 * The CSS of the header, footer and navigation, written once per page after the base rules when a region or a `nav`
 * node is rendered. Zero specificity, and token variables with fallbacks, like the content pages' CSS.
 */
export function chromeCss(root: string): string {
  const s = `:where(${root})`;
  const navs = `${s} :where(.pb-site-nav, .pb-nav)`;
  const md = 'var(--space-md, 16px)';
  const line = '1px solid var(--color-border, rgba(0, 0, 0, 0.12))';
  const outline = '2px solid var(--color-primary, currentColor)';
  return [
    `${s} .pb-skip { position: absolute; z-index: 1000; left: ${md}; top: ${md}; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; background: var(--color-surface, #fff); color: var(--color-text-primary, #111); }`,
    `${s} .pb-skip:focus { width: auto; height: auto; clip-path: none; padding: var(--space-sm, 8px) ${md}; outline: ${outline}; }`,
    // Main takes focus from the skip link only to move the starting point; a ring around the whole page is noise.
    `${s} :where(#pb-main):focus { outline: none; }`,
    `${s} .pb-site-header { border-bottom: ${line}; }`,
    `${s} .pb-site-footer { border-top: ${line}; }`,
    `${s} .pb-site-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: ${md}; max-width: 72rem; margin: 0 auto; padding: ${md} var(--space-lg, 24px); overflow-wrap: anywhere; }`,
    `${s} .pb-site-name { font-weight: var(--font-weight-bold, 700); color: inherit; text-decoration: none; }`,
    `${s} .pb-site-note { margin: 0; }`,
    `${navs} ul { display: flex; flex-wrap: wrap; gap: var(--space-xs, 4px) ${md}; margin: 0; padding: 0; list-style: none; }`,
    `${navs} a { color: inherit; text-decoration: none; }`,
    `${navs} a[aria-current] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 0.25em; }`,
    `${s} :where(.pb-site-header, .pb-site-footer, .pb-nav) a:focus-visible { outline: ${outline}; outline-offset: 2px; }`,
  ].join('\n');
}
