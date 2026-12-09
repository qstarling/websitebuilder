import { isRecord, own } from '@portfolio-blog/document/helpers';
import type { ContentItem, ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { absoluteVariantUrl, escapeHtml, sanitizeUrl, shareVariant } from '@portfolio-blog/renderer';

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

/** An enclosure: the file's absolute address, size and type. */
interface Enclosure extends EnclosureFile {
  url: string;
}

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
 * The cover of `item` as an enclosure. An asset's is the JPEG or PNG file a link preview shows (see `shareVariant`), at
 * its bundled or public address; an address's is found in `sized`. None when the size of the file is not known.
 */
function coverEnclosure(item: ContentItem, sized: Map<string, EnclosureFile>, files: { siteBase: string; assets?: SiteDocument['assets']; assetPath?: string }): Enclosure | undefined {
  const cover: unknown = item.coverImage;
  if (!isRecord(cover)) return undefined;
  if (typeof cover.assetId === 'string') {
    const asset = isRecord(files.assets) ? own(files.assets, cover.assetId) : undefined;
    const variant = isRecord(asset) && asset.type === 'image' ? shareVariant(asset) : undefined;
    const url = variant === undefined ? undefined : absoluteVariantUrl(variant, files.siteBase, files.assetPath);
    return url === undefined || variant?.bytes === undefined ? undefined : { url, bytes: variant.bytes, mimeType: variant.mimeType };
  }
  const address = cover.url;
  const url = typeof address === 'string' ? sanitizeUrl(address) : null;
  const file = url !== null && /^https?:\/\//i.test(url) ? sized.get(address as string) : undefined;
  return file === undefined ? undefined : { url: url!, ...file };
}

/**
 * An RSS 2.0 feed of the newest published posts. `siteBase` is the absolute address of the
 * site root (origin plus base path, no trailing slash), and `entries` are newest first.
 * Each item has the post's title, address, date, excerpt and tags; the body stays on the site.
 * A cover image becomes an enclosure only when its size is known, since RSS requires the length in bytes: an asset's
 * from its variant, an address's from `assets` (the document's asset pipeline files); otherwise the item has no
 * enclosure. `assetPath` is where bundled asset files are, e.g. `/assets`.
 */
export function rssFeed(options: {
  siteBase: string;
  listing: ContentListing;
  listingRoute: string;
  entries: readonly FeedEntry[];
  lang: string;
  assets?: SiteDocument['assets'];
  assetPath?: string;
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
    const enclosure = coverEnclosure(item, sized, options);
    if (enclosure !== undefined) {
      parts.push(`    <enclosure url="${xml(enclosure.url)}" length="${enclosure.bytes}" type="${xml(enclosure.mimeType)}"/>`);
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
