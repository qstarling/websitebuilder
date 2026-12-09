/**
 * Posts and projects -> HTML. Each item gets an article page, and each collection a listing
 * page of its published items, newest first. A collection with a listing page also gets a page
 * per tag (`<listing>/tags/<slug>`) and an index of its tags (`<listing>/tags`). All of them use
 * the document's design tokens, so they match the rest of the site without any per-node styling.
 */

import { isPublished, isRecord, publishedTime, type ContentKind } from '@portfolio-blog/document/helpers';
import type { ContentItem, ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { buildTokenIndex } from './css.js';
import { COLUMN_IMAGE_SIZES, assetPicture, pictureHtml } from './assets.js';
import { escapeHtml, sanitizeUrl, tag } from './escape.js';
import { renderMarkdown } from './markdown.js';
import { buildBreakpoints } from './layout.js';
import { aroundMain, baseCss, checkOptions, indexChildren, siteChrome } from './render.js';
import { sceneCss } from './scene.js';
import type { Current } from './site-nav.js';
import { cleanRoute, getListing, siteLink } from './routes.js';
import type { RenderOptions, RenderResult, RenderWarning } from './types.js';

export type { ContentKind } from '@portfolio-blog/document/helpers';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** The posts or projects of `doc`, drafts included. */
export function items(doc: SiteDocument, kind: ContentKind): ContentItem[] {
  const list = isRecord(doc.content) ? (doc.content as Record<string, unknown>)[kind] : undefined;
  return Array.isArray(list) ? (list as unknown[]).filter((item): item is ContentItem => isRecord(item) && typeof item.id === 'string') : [];
}

/**
 * A collection's published items, newest first, then by title and id so the order never depends on the array.
 * With `now` (ms), items dated after it are scheduled and left out.
 */
export function publishedItems(doc: SiteDocument, kind: ContentKind, now?: number): ContentItem[] {
  return items(doc, kind)
    .filter((item) => isPublished(item, now))
    .sort((a, b) => {
      const byTime = (publishedTime(b) ?? 0) - (publishedTime(a) ?? 0);
      if (byTime !== 0) return byTime;
      const titleA = String(a.title ?? '');
      const titleB = String(b.title ?? '');
      const byTitle = titleA.localeCompare(titleB, 'en');
      return byTitle !== 0 ? byTitle : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** `1 May 2024`, from the UTC date, so output is the same in every time zone and locale. */
export function formatDate(iso: string): string | null {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** The item's tags: non-empty strings, trimmed, each once. */
function itemTags(item: ContentItem): string[] {
  if (!Array.isArray(item.tags)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const value of item.tags as unknown[]) {
    if (typeof value !== 'string') continue;
    const name = value.trim();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    tags.push(name);
  }
  return tags;
}

const RESERVED_SLUG = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const MAX_SLUG_LENGTH = 60;

/**
 * The URL segment of a tag: lowercase ASCII letters and digits joined by `-`, with accents
 * dropped (`Café Racer` -> `cafe-racer`). Tags that differ only in case or punctuation share a
 * slug, and so a page. Empty when nothing usable is left (a tag of only symbols or emoji): such
 * a tag is shown but gets no page.
 */
export function tagSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/^-+|-+$/g, '');
  // Names Windows will not create as files or folders.
  return RESERVED_SLUG.test(slug) ? `${slug}-tag` : slug;
}

/** The route of a collection's tag index, from its listing route: `/blog` -> `/blog/tags`. */
export function tagIndexRoute(listingRoute: string): string {
  const base = cleanRoute(listingRoute);
  return base === '/' ? '/tags' : `${base}/tags`;
}

/** The route of one tag's page: `/blog` and `TypeScript` -> `/blog/tags/typescript`. */
export function tagRoute(listingRoute: string, slug: string): string {
  return `${tagIndexRoute(listingRoute)}/${slug}`;
}

/** A tag of a collection and the published items that carry it. */
export interface ContentTag {
  /** The URL segment, from `tagSlug`. */
  slug: string;
  /** How the tag is shown: its spelling on the newest item that carries it. */
  name: string;
  /** The published items with this tag, newest first. */
  items: ContentItem[];
}

/**
 * The tags of a collection's published items, sorted by name. Drafts (and, with `now`, scheduled
 * items) do not count, so a tag only used on them has no page. Tags with an empty slug are left out.
 */
export function collectTags(doc: SiteDocument, kind: ContentKind, now?: number): ContentTag[] {
  const bySlug = new Map<string, ContentTag>();
  for (const item of publishedItems(doc, kind, now)) {
    const slugs = new Set<string>();
    for (const name of itemTags(item)) {
      const slug = tagSlug(name);
      if (slug === '' || slugs.has(slug)) continue;
      slugs.add(slug);
      const entry = bySlug.get(slug);
      if (entry) entry.items.push(item);
      else bySlug.set(slug, { slug, name, items: [item] });
    }
  }
  return [...bySlug.values()].sort((a, b) => {
    const byName = a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
    return byName !== 0 ? byName : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
  });
}

/** The date, and the tags (as links to their pages when the collection has a listing). */
function meta(item: ContentItem, listing: ContentListing | undefined, basePath: string): string {
  const parts: string[] = [];
  const time = publishedTime(item);
  if (time === null) parts.push(tag('span', { class: 'pb-draft' }, 'Draft'));
  else parts.push(tag('time', { datetime: new Date(time).toISOString() }, escapeHtml(formatDate(item.publishedAt as string) ?? '')));
  const tags = itemTags(item);
  if (tags.length > 0) {
    const chips = tags.map((name) => {
      const slug = tagSlug(name);
      return listing && slug !== ''
        ? tag('a', { class: 'pb-tag', href: siteLink(tagRoute(listing.route, slug), basePath), rel: 'tag' }, escapeHtml(name))
        : tag('span', { class: 'pb-tag' }, escapeHtml(name));
    });
    parts.push(tag('span', { class: 'pb-tags' }, chips.join(' ')));
  }
  return tag('p', { class: 'pb-meta' }, parts.join(' '));
}

/** What rendering a content page's images needs. */
interface ImageContext {
  basePath: string;
  assetPath: string | undefined;
  warn: (warning: RenderWarning) => void;
}

/** A cover from the assets, as a `<picture>`, or nothing with a warning. */
function assetCover(doc: SiteDocument, item: ContentItem, id: string, attributes: Record<string, string>, ctx: ImageContext): string {
  const picture = assetPicture(doc, id, ctx.basePath, ctx.assetPath);
  if (picture === 'missing') {
    ctx.warn({ code: 'missing-asset', message: `The cover image of "${item.title}" was left out: the site has no asset "${id}".` });
    return '';
  }
  if (picture === 'not-image') {
    ctx.warn({ code: 'invalid-url', message: `The cover image of "${item.title}" was left out: asset "${id}" is not an image.` });
    return '';
  }
  return pictureHtml(picture, attributes, COLUMN_IMAGE_SIZES);
}

/** A cover at an address, as an `<img>`, or nothing with a warning. */
function urlCover(item: ContentItem, url: unknown, attributes: Record<string, string>, ctx: ImageContext): string {
  const address = typeof url === 'string' ? url.trim() : '';
  if (!/^https?:\/\//i.test(address) || sanitizeUrl(address) === null) {
    ctx.warn({ code: 'invalid-url', message: `The cover image of "${item.title}" was left out: it must be an absolute http(s) address.` });
    return '';
  }
  return tag('img', { class: attributes.class, src: address, alt: attributes.alt, loading: 'lazy', decoding: 'async' });
}

/**
 * The item's cover: an asset's `<picture>` or an address's `<img>`, with an empty alt when it is decorative.
 * `checkAlt` warns when it has no alt text and is not decorative; listings show the cover again, so they do not.
 */
function coverImage(doc: SiteDocument, item: ContentItem, className: string, ctx: ImageContext, checkAlt: boolean): string {
  const cover = item.coverImage;
  if (!isRecord(cover)) return '';
  const decorative = cover.decorative === true;
  const alt = !decorative && typeof cover.alt === 'string' ? cover.alt : '';
  const attributes = { class: className, alt };
  const html = typeof cover.assetId === 'string' ? assetCover(doc, item, cover.assetId, attributes, ctx) : urlCover(item, cover.url, attributes, ctx);
  if (html !== '' && checkAlt && !decorative && alt.trim() === '') {
    ctx.warn({ code: 'missing-alt', message: `The cover image of "${item.title}" has no alt text; describe it, or mark it decorative.` });
  }
  return html;
}

/**
 * The look of article and listing pages. Every value comes from a token variable with a
 * fallback, so a document that leaves a token out still renders sensibly.
 */
function contentCss(root: string): string {
  const s = `:where(${root})`;
  return [
    `${s} .pb-content { max-width: 44rem; margin: 0 auto; padding: var(--space-xxl, 48px) var(--space-lg, 24px); }`,
    `${s} .pb-content a { color: var(--color-primary, currentColor); }`,
    `${s} .pb-back { margin-bottom: var(--space-xl, 32px); font-size: var(--font-size-sm, 14px); }`,
    `${s} .pb-content h1 { font-family: var(--font-family-serif, inherit); font-size: 2.6em; line-height: var(--line-height-tight, 1.2); font-weight: var(--font-weight-medium, 500); }`,
    `${s} .pb-meta { margin-top: var(--space-sm, 8px); color: var(--color-text-secondary, inherit); opacity: 0.8; font-size: var(--font-size-sm, 14px); }`,
    `${s} .pb-tag { display: inline-block; margin-left: var(--space-xs, 4px); padding: 0 var(--space-sm, 8px); border-radius: var(--radius-full, 999px); background: var(--color-surface, transparent); }`,
    `${s} .pb-content a.pb-tag { color: inherit; text-decoration: none; }`,
    `${s} .pb-content a.pb-tag:hover, ${s} .pb-content a.pb-tag:focus-visible { color: var(--color-primary, currentColor); text-decoration: underline; }`,
    `${s} .pb-browse { margin-top: var(--space-md, 16px); font-size: var(--font-size-sm, 14px); }`,
    `${s} .pb-tag-list { list-style: none; display: flex; flex-wrap: wrap; gap: var(--space-sm, 8px); margin: var(--space-xl, 32px) 0 0; padding: 0; }`,
    `${s} .pb-tag-list .pb-tag { margin-left: 0; }`,
    `${s} .pb-count { opacity: 0.7; }`,
    `${s} .pb-draft { font-weight: var(--font-weight-bold, 700); color: var(--color-warning, inherit); }`,
    `${s} .pb-cover { display: block; width: 100%; height: auto; margin-top: var(--space-xl, 32px); border-radius: var(--radius-sm, 4px); }`,
    `${s} .pb-body { margin-top: var(--space-xl, 32px); line-height: var(--line-height-relaxed, 1.7); }`,
    `${s} .pb-body > * + * { margin-top: var(--space-md, 16px); }`,
    `${s} .pb-body :where(h1, h2, h3, h4, h5, h6) { margin-top: var(--space-xl, 32px); line-height: var(--line-height-tight, 1.2); font-family: var(--font-family-serif, inherit); }`,
    `${s} .pb-body img { max-width: 100%; height: auto; }`,
    `${s} .pb-body blockquote { margin-left: 0; padding-left: var(--space-md, 16px); border-left: 3px solid var(--color-primary, currentColor); }`,
    `${s} .pb-body pre { overflow-x: auto; padding: var(--space-md, 16px); background: var(--color-surface, transparent); }`,
    `${s} .pb-body code { font-family: var(--font-family-mono, monospace); font-size: 0.9em; }`,
    `${s} .pb-intro { margin-top: var(--space-sm, 8px); font-size: var(--font-size-lg, 18px); }`,
    `${s} .pb-list { list-style: none; margin: var(--space-xl, 32px) 0 0; padding: 0; }`,
    `${s} .pb-item { padding: var(--space-lg, 24px) 0; border-top: 1px solid var(--color-border, rgba(0, 0, 0, 0.12)); }`,
    `${s} .pb-item h2 { font-family: var(--font-family-serif, inherit); font-size: var(--font-size-xl, 20px); }`,
    `${s} .pb-item h2 a { color: inherit; text-decoration: none; }`,
    `${s} .pb-item h2 a:hover, ${s} .pb-item h2 a:focus-visible { color: var(--color-primary, currentColor); text-decoration: underline; }`,
    `${s} .pb-item .pb-cover { margin: 0 0 var(--space-md, 16px); }`,
    `${s} .pb-item .pb-excerpt { margin-top: var(--space-sm, 8px); }`,
    `${s} .pb-empty { margin-top: var(--space-xl, 32px); }`,
  ].join('\n');
}

/** A content page's `<main>`, and what it is for the site navigation's `aria-current`. */
interface Built {
  html: string;
  current: Current;
}

type Builder = (ctx: ImageContext & { now: number | undefined }) => Built | null;

/** Builds a content page, with the site header and footer around it. Nothing when `build` finds nothing to show. */
function finish(doc: SiteDocument, options: RenderOptions, build: Builder): RenderResult {
  const setup = checkOptions(options);
  const warnings: RenderWarning[] = [];
  const warn = (warning: RenderWarning) => warnings.push(warning);
  const tokens = buildTokenIndex(doc.tokens, warn);
  const page = build({ basePath: setup.basePath, assetPath: setup.assetPath, now: setup.now, warn });
  if (page === null) return { html: '', css: '', warnings };
  const chrome = siteChrome(doc, {
    ...setup,
    sceneWasm: options.sceneWasm,
    breakpoints: buildBreakpoints(options.breakpoints),
    tokens,
    children: indexChildren(doc, () => {}),
    warn,
    current: page.current,
    chrome: options.chrome ?? 'on',
  });
  const scenes = chrome.scenes ? sceneCss(`:where(${setup.root})`) : '';
  const css = [baseCss(setup.root, tokens, setup.mode), chrome.css, scenes, contentCss(setup.root)].filter(Boolean).join('\n');
  return { html: aroundMain(chrome, page.html), css, warnings, ...(chrome.scenes ? { scenes: true as const } : {}) };
}

/**
 * Renders one post or project as an article: a link back to the listing (when the collection
 * has one), the title, the date and tags, the cover image and the Markdown body. Drafts render
 * too, marked as drafts, so the editor can preview them; the publisher leaves them out.
 */
export function renderContentItem(doc: SiteDocument, kind: ContentKind, id: string, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, (ctx) => {
    const { basePath, warn } = ctx;
    const item = items(doc, kind).find((candidate) => candidate.id === id);
    if (!item) {
      warn({ code: 'missing-page', message: `There is no ${kind === 'posts' ? 'post' : 'project'} "${id}".` });
      return null;
    }
    const listing = getListing(doc, kind);
    const back = listing
      ? tag('p', { class: 'pb-back' }, tag('a', { href: siteLink(listing.route, basePath) }, `← ${escapeHtml(String(listing.title ?? ''))}`))
      : '';
    const header = tag('header', {}, tag('h1', {}, escapeHtml(String(item.title ?? ''))) + meta(item, listing, basePath));
    const body = renderMarkdown(typeof item.body === 'string' ? item.body : '', {
      basePath,
      warn: (warning) => warn({ ...warning, message: `"${item.title}": ${warning.message}` }),
      resolveAsset: (assetId) => assetPicture(doc, assetId, basePath, ctx.assetPath),
    });
    const article = tag('article', { class: 'pb-content pb-article' },
      back + header + coverImage(doc, item, 'pb-cover', ctx, true) + (body === '' ? '' : tag('div', { class: 'pb-body' }, `\n${body}\n`)));
    const html = tag('main', { class: 'pb-page', 'data-content-kind': kind, 'data-content-id': item.id }, article);
    return { html, current: { route: typeof item.route === 'string' ? item.route : '', inListing: kind } };
  });
}

/** A list of items, newest first, as on a listing page; the empty message when there are none. */
function itemList(doc: SiteDocument, items: ContentItem[], listing: ContentListing, ctx: ImageContext): string {
  const { basePath } = ctx;
  const entries = items.map((item) => {
    const href = siteLink(item.route, basePath);
    const excerpt = typeof item.excerpt === 'string' && item.excerpt !== '' ? tag('p', { class: 'pb-excerpt' }, escapeHtml(item.excerpt)) : '';
    return tag('li', { class: 'pb-item', 'data-content-id': item.id },
      coverImage(doc, item, 'pb-cover', ctx, false) +
      tag('h2', {}, tag('a', { href }, escapeHtml(String(item.title ?? '')))) +
      meta(item, listing, basePath) +
      excerpt);
  });
  return entries.length > 0
    ? tag('ul', { class: 'pb-list' }, `\n${entries.join('\n')}\n`)
    : tag('p', { class: 'pb-empty' }, 'Nothing has been published here yet.');
}

function noListing(kind: ContentKind, warn: (warning: RenderWarning) => void): null {
  warn({ code: 'missing-page', message: `The ${kind} have no listing page.` });
  return null;
}

/**
 * Renders a collection's listing page: its title and description, a link to the tag index
 * when any published item has tags, then every published item, newest first.
 */
export function renderContentListing(doc: SiteDocument, kind: ContentKind, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, (ctx) => {
    const { basePath, now, warn } = ctx;
    const listing = getListing(doc, kind);
    if (!listing) return noListing(kind, warn);
    const intro = typeof listing.description === 'string' && listing.description !== ''
      ? tag('p', { class: 'pb-intro' }, escapeHtml(listing.description))
      : '';
    const browse = collectTags(doc, kind, now).length > 0
      ? tag('p', { class: 'pb-browse' }, tag('a', { href: siteLink(tagIndexRoute(listing.route), basePath) }, 'Browse by tag'))
      : '';
    const header = tag('header', {}, tag('h1', {}, escapeHtml(String(listing.title ?? ''))) + intro + browse);
    const list = itemList(doc, publishedItems(doc, kind, now), listing, ctx);
    const html = tag('main', { class: 'pb-page', 'data-listing': kind }, tag('div', { class: 'pb-content pb-listing' }, header + list));
    return { html, current: { route: listing.route, listing: kind } };
  });
}

/** The title of a tag's page, e.g. `Posts tagged "TypeScript"`. */
export function tagPageTitle(kind: ContentKind, name: string): string {
  return `${kind === 'posts' ? 'Posts' : 'Projects'} tagged “${name}”`;
}

/** Renders the page of one tag: a link back to the listing, then the published items with that tag, newest first. */
export function renderTagPage(doc: SiteDocument, kind: ContentKind, slug: string, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, (ctx) => {
    const { basePath, now, warn } = ctx;
    const listing = getListing(doc, kind);
    if (!listing) return noListing(kind, warn);
    const entry = collectTags(doc, kind, now).find((candidate) => candidate.slug === slug);
    if (!entry) {
      warn({ code: 'missing-page', message: `No published ${kind === 'posts' ? 'post' : 'project'} has the tag "${slug}".` });
      return null;
    }
    const back = tag('p', { class: 'pb-back' },
      tag('a', { href: siteLink(listing.route, basePath) }, `← ${escapeHtml(String(listing.title ?? ''))}`) + ' · ' +
      tag('a', { href: siteLink(tagIndexRoute(listing.route), basePath) }, 'All tags'));
    const header = tag('header', {}, tag('h1', {}, escapeHtml(tagPageTitle(kind, entry.name))));
    const list = itemList(doc, entry.items, listing, ctx);
    const html = tag('main', { class: 'pb-page', 'data-listing': kind, 'data-tag': entry.slug },
      tag('div', { class: 'pb-content pb-listing pb-tag-page' }, back + header + list));
    return { html, current: { route: tagRoute(listing.route, entry.slug), inListing: kind } };
  });
}

/** Renders a collection's tag index: every tag of its published items, with how many items carry it. */
export function renderTagIndex(doc: SiteDocument, kind: ContentKind, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, ({ basePath, now, warn }) => {
    const listing = getListing(doc, kind);
    if (!listing) return noListing(kind, warn);
    const tags = collectTags(doc, kind, now);
    const back = tag('p', { class: 'pb-back' }, tag('a', { href: siteLink(listing.route, basePath) }, `← ${escapeHtml(String(listing.title ?? ''))}`));
    const header = tag('header', {}, tag('h1', {}, 'Tags'));
    const list = tags.length > 0
      ? tag('ul', { class: 'pb-tag-list' }, `\n${tags.map((entry) => tag('li', {},
        tag('a', { class: 'pb-tag', href: siteLink(tagRoute(listing.route, entry.slug), basePath), rel: 'tag' },
          `${escapeHtml(entry.name)} ${tag('span', { class: 'pb-count' }, String(entry.items.length))}`))).join('\n')}\n`)
      : tag('p', { class: 'pb-empty' }, 'Nothing published here has tags yet.');
    const html = tag('main', { class: 'pb-page', 'data-listing': kind, 'data-tags': '' },
      tag('div', { class: 'pb-content pb-listing pb-tag-index' }, back + header + list));
    return { html, current: { route: tagIndexRoute(listing.route), inListing: kind } };
  });
}
