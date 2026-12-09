/**
 * What a published page says about itself in its head besides its own title and description: the title with the
 * site's name after it, the site's description where the page has none, the site's icon, and, once the site's address
 * is known, the canonical link, Open Graph and the Twitter card. Only the functions that write whole HTML documents
 * import it, so a bundle that renders fragments alone (the editor's canvas and previews) leaves it out.
 */

import { LOCAL_HOST, isRecord, own, publishedTime } from '@portfolio-blog/document/helpers';
import type { AssetRef, SiteDocument } from '@portfolio-blog/schema-ts';
import { imageVariants, variantUrl, type ImageVariant } from './assets.js';
import { escapeHtml, sanitizeUrl } from './escape.js';
import { checkOptions, type HtmlDocumentOptions } from './render.js';

/** A page as its head describes it. */
export interface HeadSubject {
  /** Its own title, without the site's name. */
  title: string;
  description?: unknown;
  /** `article` for a post or project, `website` for anything else. */
  type: 'website' | 'article';
  /** A post's or project's cover (`ContentImage`), its first choice of share image. */
  cover?: unknown;
  /** A page's share image (an asset id), its choice after a cover. */
  image?: unknown;
  /** A post's or project's publication time. */
  publishedAt?: unknown;
}

/** What `wrapHtmlDocument` puts in the head for a subject. */
export interface DocumentMeta {
  title: string;
  description: string;
  /** The extra lines (see {@link headExtras}). */
  head: string;
}

/** The narrowest share image at least this wide is used, as large link previews ask for. */
const SHARE_WIDTH = 1200;
/** The smallest icon, and the size of an Apple touch icon, in px. */
const ICON_WIDTH = 32;
const TOUCH_ICON_WIDTH = 180;

const SHARE_TYPES = ['image/jpeg', 'image/png'];
const ICON_TYPES = ['image/png', 'image/jpeg'];

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
/** A string as written (a page's own description is used untrimmed, as it always was), or `''`. */
const written = (value: unknown): string => (typeof value === 'string' ? value : '');

function site(doc: SiteDocument): Record<string, unknown> {
  return isRecord(doc.site) ? doc.site : {};
}

function imageAsset(doc: SiteDocument, id: unknown): AssetRef | undefined {
  const asset = typeof id === 'string' && isRecord(doc.assets) ? own(doc.assets, id) : undefined;
  return isRecord(asset) && asset.type === 'image' ? asset : undefined;
}

/** `title · site name`, unless the site has no name or the title is the name. */
export function titleWithSite(doc: SiteDocument, title: string): string {
  const name = text(site(doc).name);
  return name === '' || name === title.trim() ? title : `${title} · ${name}`;
}

/** The title, description and extra head lines of `subject`'s page. */
export function documentMeta(doc: SiteDocument, subject: HeadSubject, options: HtmlDocumentOptions): DocumentMeta {
  const description = written(subject.description) || written(site(doc).description);
  return { title: titleWithSite(doc, subject.title), description, head: headExtras(doc, { ...subject, description }, options) };
}

/** The narrowest of `asset`'s variants of the first type in `types` that has one at least `min` px wide. */
function narrowestAtLeast(asset: AssetRef, types: readonly string[], min: number): ImageVariant | undefined {
  const variants = imageVariants(asset).sort((a, b) => a.width - b.width);
  for (const type of types) {
    const found = variants.find((variant) => variant.mimeType === type && variant.width >= min);
    if (found) return found;
  }
  return undefined;
}

/**
 * The variant a link preview shows of `asset`: JPEG or PNG only, which every preview reads; the narrowest at least
 * 1200 px wide, else the widest. None when it has no such variant (only AVIF or WebP).
 */
export function shareVariant(asset: AssetRef): ImageVariant | undefined {
  const usable = imageVariants(asset).filter((variant) => SHARE_TYPES.includes(variant.mimeType)).sort((a, b) => a.width - b.width);
  return usable.find((variant) => variant.width >= SHARE_WIDTH) ?? usable[usable.length - 1];
}

/**
 * The file a link preview shows of `asset` (its {@link shareVariant}) and its absolute address on a site at `siteUrl`:
 * its bundled copy under `assetPath`, or else the asset pipeline's address when it is public. None without such a
 * file, or for one only this computer serves.
 */
export function shareFile(asset: AssetRef, siteUrl: string, assetPath: string | undefined): { url: string; variant: ImageVariant } | undefined {
  const variant = shareVariant(asset);
  if (variant === undefined) return undefined;
  if (assetPath !== undefined && variant.file !== undefined) return { url: `${siteUrl}${assetPath}/${variant.file}`, variant };
  const url = sanitizeUrl(variant.url);
  return url !== null && /^https?:\/\//i.test(url) && !LOCAL_HOST.test(url) ? { url, variant } : undefined;
}

/** The share image: an absolute address, with its size and text alternative when known. */
interface ShareImage {
  url: string;
  width?: number;
  height?: number;
  alt: string;
}

function assetShareImage(asset: AssetRef | undefined, siteUrl: string, assetPath: string | undefined, alt: string): ShareImage | undefined {
  const file = asset === undefined ? undefined : shareFile(asset, siteUrl, assetPath);
  return file === undefined ? undefined : { url: file.url, width: file.variant.width, height: file.variant.height, alt };
}

/** The first of the cover, the page's image and the site's image that can be shown (D10). */
function shareImage(doc: SiteDocument, subject: HeadSubject, siteUrl: string, assetPath: string | undefined): ShareImage | undefined {
  const cover = isRecord(subject.cover) ? subject.cover : undefined;
  const coverAlt = cover !== undefined && cover.decorative !== true ? text(cover.alt) : '';
  const coverUrl = cover === undefined || cover.assetId !== undefined ? null : sanitizeUrl(cover.url);
  // A cover at an address on this computer is no share image, like a pipeline file there.
  const fromCover = coverUrl !== null && /^https?:\/\//i.test(coverUrl)
    ? (LOCAL_HOST.test(coverUrl) ? undefined : { url: coverUrl, alt: coverAlt })
    : assetShareImage(imageAsset(doc, cover?.assetId), siteUrl, assetPath, coverAlt);
  return fromCover
    ?? assetShareImage(imageAsset(doc, subject.image), siteUrl, assetPath, '')
    ?? assetShareImage(imageAsset(doc, site(doc).image), siteUrl, assetPath, '');
}

/** The icon links for the site's favicon, linked from the site (or the pipeline) like any image. */
function iconLinks(doc: SiteDocument, basePath: string, assetPath: string | undefined): string {
  const asset = imageAsset(doc, site(doc).favicon);
  const icon = asset === undefined ? undefined : narrowestAtLeast(asset, ICON_TYPES, ICON_WIDTH);
  const href = icon === undefined ? null : variantUrl(icon, basePath, assetPath);
  if (href === null) return '';
  const touch = narrowestAtLeast(asset!, ICON_TYPES, TOUCH_ICON_WIDTH);
  const touchHref = touch === undefined ? null : variantUrl(touch, basePath, assetPath);
  return `\n<link rel="icon" type="${escapeHtml(icon!.mimeType)}" sizes="${icon!.width}x${icon!.height}" href="${escapeHtml(href)}">` +
    (touchHref === null ? '' : `\n<link rel="apple-touch-icon" href="${escapeHtml(touchHref)}">`);
}

const property = (name: string, content: string) => `\n<meta property="${name}" content="${escapeHtml(content)}">`;

/** The Open Graph lines, from the canonical link to the Twitter card. */
function shareLines(doc: SiteDocument, subject: HeadSubject, canonical: string, image: ShareImage | undefined): string {
  const description = text(subject.description);
  const siteName = text(site(doc).name);
  const published = subject.type === 'article' ? publishedTime({ publishedAt: subject.publishedAt as string | null | undefined }) : null;
  return [
    `\n<link rel="canonical" href="${escapeHtml(canonical)}">`,
    property('og:type', subject.type),
    property('og:title', subject.title),
    description === '' ? '' : property('og:description', description),
    property('og:url', canonical),
    siteName === '' ? '' : property('og:site_name', siteName),
    image === undefined ? '' : property('og:image', image.url),
    image?.width === undefined ? '' : property('og:image:width', String(image.width)),
    image?.height === undefined ? '' : property('og:image:height', String(image.height)),
    image === undefined || image.alt === '' ? '' : property('og:image:alt', image.alt),
    published === null ? '' : property('article:published_time', new Date(published).toISOString()),
    `\n<meta name="twitter:card" content="${image === undefined ? 'summary' : 'summary_large_image'}">`,
  ].join('');
}

/**
 * The head lines after the description, each starting with a newline: the icon links when the site has an icon, then,
 * only when `options` give the site's address and the page's canonical address (both absolute, as the publisher sets
 * them), the canonical link, Open Graph, `article:published_time` for a post or project, and the Twitter card. Every
 * value is escaped.
 */
function headExtras(doc: SiteDocument, subject: HeadSubject, options: HtmlDocumentOptions): string {
  const { basePath, assetPath } = checkOptions(options);
  const icons = iconLinks(doc, basePath, assetPath);
  const siteUrl = sanitizeUrl(options.siteUrl);
  const canonical = sanitizeUrl(options.canonical);
  if (siteUrl === null || canonical === null || !/^https?:\/\//i.test(siteUrl) || !/^https?:\/\//i.test(canonical)) return icons;
  return icons + shareLines(doc, subject, canonical, shareImage(doc, subject, siteUrl, assetPath));
}
