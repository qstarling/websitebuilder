import type { ContentItem, ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { escapeHtml, sanitizeUrl } from '@portfolio-blog/renderer';

/** Where the feed is written, at the root of the site. */
export const FEED_PATH = 'feed.xml';

/** How many posts the feed carries: the newest ones. Readers keep older items themselves. */
export const FEED_LIMIT = 20;

export interface FeedEntry {
  item: ContentItem;
  /** The post's route as published, e.g. `/blog/hello`. */
  route: string;
}

/** `Wed, 01 May 2024 10:00:00 GMT`: the RFC 822 date RSS asks for. */
function rssDate(iso: string): string | null {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? new Date(time).toUTCString() : null;
}

const xml = (value: string): string => escapeHtml(value);

/** Characters XML 1.0 does not allow, even escaped. Document text could contain them. */
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;
const text = (value: unknown): string => xml(String(value ?? '').replace(INVALID_XML, ''));

/** What an enclosure needs to say about a file: its size in bytes and its type. */
interface EnclosureFile {
  bytes: number;
  mimeType: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The files the asset pipeline describes, by address, for those whose size it recorded. A cover image is an
 * address, so this is how its size is found: an enclosure without its real `length` is invalid RSS.
 */
function enclosureFiles(assets: SiteDocument['assets'] | undefined): Map<string, EnclosureFile> {
  const files = new Map<string, EnclosureFile>();
  for (const asset of isRecord(assets) ? Object.values(assets) : []) {
    if (!isRecord(asset) || !Array.isArray(asset.variants)) continue;
    for (const variant of asset.variants as unknown[]) {
      if (!isRecord(variant) || typeof variant.url !== 'string' || typeof variant.mimeType !== 'string') continue;
      const { bytes } = variant;
      if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 && !files.has(variant.url)) {
        files.set(variant.url, { bytes, mimeType: variant.mimeType });
      }
    }
  }
  return files;
}

/**
 * An RSS 2.0 feed of the newest published posts. `siteBase` is the absolute address of the
 * site root (origin plus base path, no trailing slash), and `entries` are newest first.
 * Each item has the post's title, address, date, excerpt and tags; the body stays on the site.
 * A cover image becomes an enclosure only when `assets` (the document's asset pipeline files) gives its size,
 * since RSS requires the length in bytes; otherwise the item has no enclosure.
 */
export function rssFeed(options: {
  siteBase: string;
  listing: ContentListing;
  listingRoute: string;
  entries: readonly FeedEntry[];
  lang: string;
  assets?: SiteDocument['assets'];
}): string {
  const { siteBase, listing, listingRoute, entries, lang } = options;
  const sized = enclosureFiles(options.assets);
  const title = String(listing.title ?? '') || 'Posts';
  const description = typeof listing.description === 'string' && listing.description !== '' ? listing.description : title;
  const newest = entries[0] === undefined ? null : rssDate(String(entries[0].item.publishedAt ?? ''));
  const items = entries.slice(0, FEED_LIMIT).map(({ item, route }) => {
    const link = `${siteBase}${route}`;
    const parts = [
      `    <title>${text(item.title)}</title>`,
      `    <link>${xml(link)}</link>`,
      `    <guid isPermaLink="true">${xml(link)}</guid>`,
    ];
    const date = rssDate(String(item.publishedAt ?? ''));
    if (date !== null) parts.push(`    <pubDate>${date}</pubDate>`);
    if (typeof item.excerpt === 'string' && item.excerpt !== '') parts.push(`    <description>${text(item.excerpt)}</description>`);
    const tags = Array.isArray(item.tags) ? (item.tags as unknown[]).filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '') : [];
    for (const tag of new Set(tags.map((value) => value.trim()))) parts.push(`    <category>${text(tag)}</category>`);
    const cover = item.coverImage;
    const coverUrl = cover && typeof cover.url === 'string' ? sanitizeUrl(cover.url) : null;
    const coverFile = coverUrl !== null && /^https?:\/\//i.test(coverUrl) ? sized.get(cover!.url) : undefined;
    if (coverFile !== undefined) {
      parts.push(`    <enclosure url="${xml(coverUrl!)}" length="${coverFile.bytes}" type="${xml(coverFile.mimeType)}"/>`);
    }
    return `  <item>\n${parts.join('\n')}\n  </item>`;
  });
  const channel = [
    `  <title>${text(title)}</title>`,
    `  <link>${xml(`${siteBase}${listingRoute}`)}</link>`,
    `  <description>${text(description)}</description>`,
    `  <language>${xml(lang)}</language>`,
    `  <atom:link href="${xml(`${siteBase}/${FEED_PATH}`)}" rel="self" type="application/rss+xml"/>`,
    ...(newest === null ? [] : [`  <lastBuildDate>${newest}</lastBuildDate>`]),
    ...items,
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n<channel>\n${channel.join('\n')}\n</channel>\n</rss>\n`;
}
