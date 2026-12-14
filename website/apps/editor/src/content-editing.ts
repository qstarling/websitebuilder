/**
 * Pure helpers behind the editor's Posts and Projects panels: turning form input into the
 * stored fields and back, and keeping a draft's route in step with its title.
 */

import {
  CONTENT_DEFAULTS,
  LISTING_FIELD,
  getContent,
  isPublished,
  removeContentItem,
  slugify,
  trimTrailingSlashes,
  uniqueRoute,
  type AssetRef,
  type ContentItem,
  type ContentKind,
  type SiteDocument,
} from '@portfolio-blog/document';
import { pruneAsset } from './assets.js';

/** `"design, Process,design,  "` → `["design", "Process"]`: trimmed, empty ones and repeats dropped. */
export function parseTags(input: string): string[] {
  const tags: string[] = [];
  for (const part of input.split(',')) {
    const tag = part.trim();
    if (tag !== '' && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

export function formatTags(tags: readonly string[] | undefined): string {
  return (tags ?? []).join(', ');
}

const ISO_DATE = /^(\d{4}-\d{2}-\d{2})(T.*)?$/;

/** The `YYYY-MM-DD` value a date input shows for `publishedAt` (in UTC), or `''` for a draft. */
export function dateInputValue(publishedAt: string | null | undefined): string {
  if (typeof publishedAt !== 'string' || publishedAt === '') return '';
  const time = Date.parse(publishedAt);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : '';
}

/**
 * `publishedAt` moved to the day `date` (`YYYY-MM-DD`), keeping its time of day. Returns null
 * when `date` is not a real day.
 */
export function withDate(publishedAt: string | null | undefined, date: string): string | null {
  const day = ISO_DATE.exec(date);
  if (!day || day[2] !== undefined || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null;
  const current = typeof publishedAt === 'string' && Number.isFinite(Date.parse(publishedAt))
    ? new Date(Date.parse(publishedAt)).toISOString()
    : null;
  const time = current ? current.slice(10) : 'T00:00:00.000Z';
  const next = `${date}${time}`;
  // `2024-02-31` parses in some engines; only accept a day that round-trips.
  return new Date(Date.parse(next)).toISOString().slice(0, 10) === date ? next : null;
}

/** Where new items of a collection go: under its listing's route, or the default one. */
export function routePrefix(doc: SiteDocument, kind: ContentKind): string {
  return getContent(doc)[LISTING_FIELD[kind]]?.route ?? CONTENT_DEFAULTS[kind].routePrefix;
}

/**
 * The route an item should have after its title changes to `title`. A draft whose route was
 * made from its old title follows the new one (`/blog/untitled-post` → `/blog/my-trip`); a
 * published item, or one whose route was set by hand, keeps its route so links do not break.
 */
export function routeForTitle(doc: SiteDocument, kind: ContentKind, item: ContentItem, title: string): string {
  if (isPublished(item)) return item.route;
  const prefix = trimTrailingSlashes(routePrefix(doc, kind));
  const fromTitle = new RegExp(`^${escapeRegExp(`${prefix}/${slugify(item.title)}`)}(?:-\\d+)?$`);
  if (!fromTitle.test(item.route)) return item.route;
  return uniqueRoute(removeContentItem(doc, kind, item.id), prefix, slugify(title));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** An absolute http(s) address, the only kind of image URL the site can show. */
export function isAbsoluteHttpUrl(value: string): boolean {
  return /^https?:\/\/[^\s/?#]+\S*$/i.test(value.trim());
}

/** What the sidebar shows under an item's title. */
export function itemSummary(item: ContentItem): string {
  const date = dateInputValue(item.publishedAt);
  return date === '' ? `Draft · ${item.route}` : `${date} · ${item.route}`;
}

/** `text` with `[start, end)` replaced by `insert`, and where the caret goes: just after it. */
export function insertAtCaret(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, end, text.length));
  const to = Math.min(Math.max(start, end), text.length);
  return { text: text.slice(0, from) + insert + text.slice(to), caret: from + insert.length };
}

/**
 * A Markdown image of asset `id`, its alt text escaped so it stays the text entered: brackets and backslashes, and the
 * delimiters of emphasis, strikethrough, code and autolinks, which would otherwise be read as Markdown and dropped.
 */
export function markdownImage(alt: string, id: string): string {
  return `![${alt.replace(/[\\[\]*_~`<]/g, '\\$&')}](asset:${id})`;
}

/** `doc` with `asset` in its assets (replacing one with the same id, as a re-upload of the same file gives). */
export function withAsset(doc: SiteDocument, asset: AssetRef): SiteDocument {
  return { ...doc, assets: { ...doc.assets, [asset.id]: asset } };
}

/**
 * `next` (an edit that points somewhere at `asset`, or at nothing) with `asset` added, and the asset `previous` was
 * removed if nothing uses it any more: for replacing or removing a cover, a share image or the icon.
 */
export function swapAsset(next: SiteDocument, asset: AssetRef | undefined, previous: string | undefined): SiteDocument {
  const added = asset === undefined ? next : withAsset(next, asset);
  return previous === undefined || previous === asset?.id ? added : pruneAsset(added, previous);
}
