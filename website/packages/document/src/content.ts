/**
 * @fileoverview Blog posts and projects: the `content` part of a SiteDocument.
 *
 * Every helper is pure and returns a new document; none of them validate. Callers
 * validate the result (the editor checks the edited item with `getContentItemErrors`).
 */

import type { ContentIndex, ContentItem, ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { createUniqueId } from './ids.js';

/** The two collections a document holds. */
export type ContentKind = 'posts' | 'projects';

export const CONTENT_KINDS: readonly ContentKind[] = ['posts', 'projects'];

/** The listing field of each collection. */
export const LISTING_FIELD = { posts: 'postsListing', projects: 'projectsListing' } as const satisfies Record<
  ContentKind,
  keyof ContentIndex
>;

/** Where new items of each kind go, and what their listing is called, until the user changes it. */
export const CONTENT_DEFAULTS: Readonly<
  Record<ContentKind, { idPrefix: string; routePrefix: string; title: string; listing: ContentListing }>
> = {
  posts: { idPrefix: 'post', routePrefix: '/blog', title: 'Untitled post', listing: { route: '/blog', title: 'Blog' } },
  projects: {
    idPrefix: 'project',
    routePrefix: '/projects',
    title: 'Untitled project',
    listing: { route: '/projects', title: 'Projects' },
  },
};

export function emptyContent(): ContentIndex {
  return { posts: [], projects: [] };
}

/** The document's content, or an empty index when it has none. */
export function getContent(doc: SiteDocument): ContentIndex {
  return doc.content ?? emptyContent();
}

export function getContentItems(doc: SiteDocument, kind: ContentKind): ContentItem[] {
  return getContent(doc)[kind];
}

export function getContentItem(doc: SiteDocument, kind: ContentKind, id: string): ContentItem | undefined {
  return getContentItems(doc, kind).find((item) => item.id === id);
}

/** The publication time in ms, or null for a draft (no time, or a timestamp that does not parse). */
export function publishedTime(item: Pick<ContentItem, 'publishedAt'>): number | null {
  if (typeof item.publishedAt !== 'string' || item.publishedAt === '') return null;
  const value = item.publishedAt;
  // Date.parse rejects the leap second the schema allows (`23:59:60`), so it is read as the second after `:59`.
  // Seconds sit at index 17 in an RFC 3339 date-time.
  const leap = value.slice(17, 19) === '60';
  const time = Date.parse(leap ? `${value.slice(0, 17)}59${value.slice(19)}` : value);
  return Number.isFinite(time) ? time + (leap ? 1000 : 0) : null;
}

/**
 * True when the item has a publication time, and it is not after `now` (ms) when that is given.
 * Items without one are drafts and are not published; items dated after `now` are scheduled.
 */
export function isPublished(item: Pick<ContentItem, 'publishedAt'>, now?: number): boolean {
  const time = publishedTime(item);
  return time !== null && (now === undefined || time <= now);
}

/**
 * A URL slug for `text`: lowercase ASCII letters and digits joined by `-`, at most 60
 * characters. Accents are dropped (`Café` → `cafe`). Text with nothing usable gives `fallback`.
 */
export function slugify(text: string, fallback = 'untitled'): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    // Runs of dashes are already one dash here, so one at each end is all there can be.
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '');
  return slug === '' ? fallback : slug;
}

/**
 * `value` without the slashes at its end. By index rather than with /\/+$/: a regex anchored only at the end retries
 * from every slash of a run that does not reach the end, which is quadratic on a long run from a document.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/** A route as the publisher compares it: case and repeated or trailing slashes do not matter. */
export function routeKey(route: string): string {
  return `/${route.split('/').filter(Boolean).join('/')}`.toLowerCase();
}

/** Every route the document already publishes or reserves: pages, posts, projects and listings. */
export function usedRoutes(doc: SiteDocument): Set<string> {
  const routes = new Set<string>();
  for (const page of Object.values(doc.pages)) routes.add(routeKey(page.route));
  const content = getContent(doc);
  for (const kind of CONTENT_KINDS) {
    for (const item of content[kind]) routes.add(routeKey(item.route));
    const listing = content[LISTING_FIELD[kind]];
    if (listing) routes.add(routeKey(listing.route));
  }
  return routes;
}

/** `<prefix>/<slug>`, with `-2`, `-3`... added until no page, post, project or listing uses it. */
export function uniqueRoute(doc: SiteDocument, prefix: string, slug: string): string {
  const taken = usedRoutes(doc);
  const base = `${trimTrailingSlashes(prefix)}/${slug}`;
  let route = base;
  for (let n = 2; taken.has(routeKey(route)); n += 1) route = `${base}-${n}`;
  return route;
}

function withContent(doc: SiteDocument, content: ContentIndex): SiteDocument {
  return { ...doc, content };
}

/**
 * Adds a draft post or project, at the end of its collection. The route is made from the
 * title under the collection's listing route (`/blog/my-post`) and never clashes with another
 * route. The collection's listing page is created too, the first time, so the new item has
 * somewhere to be listed.
 */
export function addContentItem(
  doc: SiteDocument,
  kind: ContentKind,
  fields: Partial<Omit<ContentItem, 'id'>> = {},
): { document: SiteDocument; item: ContentItem } {
  const defaults = CONTENT_DEFAULTS[kind];
  const content = getContent(doc);
  const listingField = LISTING_FIELD[kind];
  const listing = content[listingField] ?? defaults.listing;
  const id = createUniqueId(defaults.idPrefix, (candidate) => content[kind].some((item) => item.id === candidate));
  const title = fields.title ?? defaults.title;
  // Reserve the listing route before choosing the item's, so a post is never put at /blog itself.
  const withListing = withContent(doc, { ...content, [listingField]: listing });
  const item: ContentItem = {
    id,
    title,
    route: fields.route ?? uniqueRoute(withListing, listing.route, slugify(title)),
    excerpt: null,
    tags: [],
    publishedAt: null,
    body: '',
    ...fields,
  };
  return {
    document: withContent(doc, { ...content, [listingField]: listing, [kind]: [...content[kind], item] }),
    item,
  };
}

/**
 * Applies `patch` to one item. Fields set to `undefined` are removed. Returns the document
 * unchanged when there is no such item.
 */
export function updateContentItem(
  doc: SiteDocument,
  kind: ContentKind,
  id: string,
  patch: Partial<Omit<ContentItem, 'id'>>,
): SiteDocument {
  const content = getContent(doc);
  if (!content[kind].some((item) => item.id === id)) return doc;
  const items = content[kind].map((item) => {
    if (item.id !== id) return item;
    const next: Record<string, unknown> = { ...item, ...patch };
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    return next as unknown as ContentItem;
  });
  return withContent(doc, { ...content, [kind]: items });
}

export function removeContentItem(doc: SiteDocument, kind: ContentKind, id: string): SiteDocument {
  const content = getContent(doc);
  return withContent(doc, { ...content, [kind]: content[kind].filter((item) => item.id !== id) });
}

/** Sets, or with `undefined` removes, a collection's listing page. */
export function setContentListing(doc: SiteDocument, kind: ContentKind, listing: ContentListing | undefined): SiteDocument {
  const content = { ...getContent(doc) };
  const field = LISTING_FIELD[kind];
  if (listing === undefined) delete content[field];
  else content[field] = listing;
  return withContent(doc, content);
}
