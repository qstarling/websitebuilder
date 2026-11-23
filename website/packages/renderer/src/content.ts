/**
 * Posts and projects -> HTML. Each item gets an article page, and each collection a listing
 * page of its published items, newest first. Both use the document's design tokens, so they
 * match the rest of the site without any per-node styling.
 */

import type { ContentItem, ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { buildTokenIndex } from './css.js';
import { escapeHtml, sanitizeUrl, withBasePath } from './escape.js';
import { renderMarkdown } from './markdown.js';
import { tag } from './nodes.js';
import { baseCss, checkOptions, wrapHtmlDocument, type HtmlDocumentOptions } from './render.js';
import type { RenderOptions, RenderResult, RenderWarning } from './types.js';

/** The two collections of `SiteDocument.content`. */
export type ContentKind = 'posts' | 'projects';

const LISTING_FIELD = { posts: 'postsListing', projects: 'projectsListing' } as const;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function items(doc: SiteDocument, kind: ContentKind): ContentItem[] {
  const list = isRecord(doc.content) ? (doc.content as Record<string, unknown>)[kind] : undefined;
  return Array.isArray(list) ? (list as unknown[]).filter((item): item is ContentItem => isRecord(item) && typeof item.id === 'string') : [];
}

/** A collection's listing settings, or undefined when it has no listing page. */
export function getListing(doc: SiteDocument, kind: ContentKind): ContentListing | undefined {
  const listing = isRecord(doc.content) ? (doc.content as Record<string, unknown>)[LISTING_FIELD[kind]] : undefined;
  return isRecord(listing) && typeof listing.route === 'string' ? (listing as unknown as ContentListing) : undefined;
}

/** The publication time in ms, or null for a draft (or a timestamp that does not parse). */
function publishedTime(item: ContentItem): number | null {
  if (typeof item.publishedAt !== 'string' || item.publishedAt === '') return null;
  const time = Date.parse(item.publishedAt);
  return Number.isFinite(time) ? time : null;
}

/** True when the item has a publication time. Items without one are drafts and are not published. */
export function isPublishedItem(item: Pick<ContentItem, 'publishedAt'>): boolean {
  return publishedTime(item as ContentItem) !== null;
}

/** A collection's published items, newest first, then by title and id so the order never depends on the array. */
export function publishedItems(doc: SiteDocument, kind: ContentKind): ContentItem[] {
  return items(doc, kind)
    .filter((item) => publishedTime(item) !== null)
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

/** `/blog//post/` -> `/blog/post`: the route as the publisher serves it. */
function cleanRoute(route: string): string {
  return `/${route.split('/').filter(Boolean).join('/')}`;
}

function siteLink(route: string, basePath: string): string {
  return withBasePath(cleanRoute(route), basePath);
}

function meta(item: ContentItem): string {
  const parts: string[] = [];
  const time = publishedTime(item);
  if (time === null) parts.push(tag('span', { class: 'pb-draft' }, 'Draft'));
  else parts.push(tag('time', { datetime: new Date(time).toISOString() }, escapeHtml(formatDate(item.publishedAt as string) ?? '')));
  const tags = Array.isArray(item.tags) ? item.tags.filter((value): value is string => typeof value === 'string' && value !== '') : [];
  if (tags.length > 0) {
    parts.push(tag('span', { class: 'pb-tags' }, tags.map((value) => tag('span', { class: 'pb-tag' }, escapeHtml(value))).join(' ')));
  }
  return tag('p', { class: 'pb-meta' }, parts.join(' '));
}

function coverImage(item: ContentItem, className: string, warn: (warning: RenderWarning) => void): string {
  const cover = item.coverImage;
  if (!isRecord(cover)) return '';
  const url = typeof cover.url === 'string' ? cover.url.trim() : '';
  if (!/^https?:\/\//i.test(url) || sanitizeUrl(url) === null) {
    warn({ code: 'invalid-url', message: `The cover image of "${item.title}" was left out: it must be an absolute http(s) address.` });
    return '';
  }
  return tag('img', { class: className, src: url, alt: typeof cover.alt === 'string' ? cover.alt : '', loading: 'lazy', decoding: 'async' });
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
    `${s} .pb-tag { display: inline-block; margin-left: var(--space-xs, 4px); padding: 0 var(--space-sm, 8px); border-radius: 999px; background: var(--color-surface, transparent); }`,
    `${s} .pb-draft { font-weight: var(--font-weight-bold, 700); color: var(--color-warning, inherit); }`,
    `${s} .pb-cover { display: block; width: 100%; height: auto; margin-top: var(--space-xl, 32px); border-radius: 4px; }`,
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

function finish(
  doc: SiteDocument,
  options: RenderOptions,
  build: (ctx: { basePath: string; root: string; warn: (warning: RenderWarning) => void }) => string,
): RenderResult {
  const { root, basePath, mode } = checkOptions(options);
  const warnings: RenderWarning[] = [];
  const warn = (warning: RenderWarning) => warnings.push(warning);
  const tokens = buildTokenIndex(doc.tokens, warn);
  const html = build({ basePath, root, warn });
  if (html === '') return { html: '', css: '', warnings };
  return { html, css: `${baseCss(root, tokens, mode)}\n${contentCss(root)}`, warnings };
}

/**
 * Renders one post or project as an article: a link back to the listing (when the collection
 * has one), the title, the date and tags, the cover image and the Markdown body. Drafts render
 * too, marked as drafts, so the editor can preview them; the publisher leaves them out.
 */
export function renderContentItem(doc: SiteDocument, kind: ContentKind, id: string, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, ({ basePath, warn }) => {
    const item = items(doc, kind).find((candidate) => candidate.id === id);
    if (!item) {
      warn({ code: 'missing-page', message: `There is no ${kind === 'posts' ? 'post' : 'project'} "${id}".` });
      return '';
    }
    const listing = getListing(doc, kind);
    const back = listing
      ? tag('p', { class: 'pb-back' }, tag('a', { href: siteLink(listing.route, basePath) }, `← ${escapeHtml(String(listing.title ?? ''))}`))
      : '';
    const header = tag('header', {}, tag('h1', {}, escapeHtml(String(item.title ?? ''))) + meta(item));
    const body = renderMarkdown(typeof item.body === 'string' ? item.body : '', {
      basePath,
      warn: (warning) => warn({ ...warning, message: `"${item.title}": ${warning.message}` }),
    });
    const article = tag('article', { class: 'pb-content pb-article' },
      back + header + coverImage(item, 'pb-cover', warn) + (body === '' ? '' : tag('div', { class: 'pb-body' }, `\n${body}\n`)));
    return tag('main', { class: 'pb-page', 'data-content-kind': kind, 'data-content-id': item.id }, article);
  });
}

/** Renders a collection's listing page: its title and description, then every published item, newest first. */
export function renderContentListing(doc: SiteDocument, kind: ContentKind, options: RenderOptions = {}): RenderResult {
  return finish(doc, options, ({ basePath, warn }) => {
    const listing = getListing(doc, kind);
    if (!listing) {
      warn({ code: 'missing-page', message: `The ${kind} have no listing page.` });
      return '';
    }
    const intro = typeof listing.description === 'string' && listing.description !== ''
      ? tag('p', { class: 'pb-intro' }, escapeHtml(listing.description))
      : '';
    const entries = publishedItems(doc, kind).map((item) => {
      const href = siteLink(item.route, basePath);
      const excerpt = typeof item.excerpt === 'string' && item.excerpt !== '' ? tag('p', { class: 'pb-excerpt' }, escapeHtml(item.excerpt)) : '';
      return tag('li', { class: 'pb-item', 'data-content-id': item.id },
        coverImage(item, 'pb-cover', warn) +
        tag('h2', {}, tag('a', { href }, escapeHtml(String(item.title ?? '')))) +
        meta(item) +
        excerpt);
    });
    const list = entries.length > 0
      ? tag('ul', { class: 'pb-list' }, `\n${entries.join('\n')}\n`)
      : tag('p', { class: 'pb-empty' }, 'Nothing has been published here yet.');
    const header = tag('header', {}, tag('h1', {}, escapeHtml(String(listing.title ?? ''))) + intro);
    return tag('main', { class: 'pb-page', 'data-listing': kind }, tag('div', { class: 'pb-content pb-listing' }, header + list));
  });
}

/** `renderContentItem` as a complete HTML document; the excerpt becomes the meta description. */
export function renderContentItemDocument(
  doc: SiteDocument,
  kind: ContentKind,
  id: string,
  options: HtmlDocumentOptions = {},
): RenderResult {
  const { lang = 'en', ...renderOptions } = options;
  const result = renderContentItem(doc, kind, id, renderOptions);
  if (result.html === '') return result;
  const item = items(doc, kind).find((candidate) => candidate.id === id)!;
  return wrapHtmlDocument(result, { lang, title: String(item.title ?? ''), description: item.excerpt });
}

/** `renderContentListing` as a complete HTML document. */
export function renderContentListingDocument(doc: SiteDocument, kind: ContentKind, options: HtmlDocumentOptions = {}): RenderResult {
  const { lang = 'en', ...renderOptions } = options;
  const result = renderContentListing(doc, kind, renderOptions);
  if (result.html === '') return result;
  const listing = getListing(doc, kind)!;
  return wrapHtmlDocument(result, { lang, title: String(listing.title ?? ''), description: listing.description });
}
