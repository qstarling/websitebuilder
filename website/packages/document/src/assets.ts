/**
 * @fileoverview Which assets a document uses: image nodes, 3D scenes, post and project covers, `asset:` images in
 * their bodies, the site's share image and icon, and pages' share images. An editor keeps every asset this lists (it
 * only prunes an asset nothing uses any more), and the publisher bundles the ones published pages show.
 *
 * The helpers read untrusted documents too (the publisher's input is not validated), so they check every value.
 */

import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { CONTENT_KINDS } from './content.js';
import { isRecord } from './records.js';

/**
 * Whether `url` is an http(s) address on this computer, which visitors of a site cannot reach: `localhost` and its
 * subdomains (with or without the final dot), `127.x.x.x`, `[::1]` and `0.0.0.0`, however the URL writes them
 * (`127.1`, `[0:0:0:0:0:0:0:1]`, upper case, after a user name), since the host is the one the URL parser makes.
 */
export function isLocalUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return LOCAL_HOSTNAME.test(host);
}

/** A hostname as the URL parser gives it (lower case, IP addresses in their shortest form) that is this computer. */
const LOCAL_HOSTNAME = /^(?:(?:[^.]+\.)*localhost\.?|127(?:\.\d{1,3}){3}|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]|0\.0\.0\.0)$/;

/** What an asset id may be in an `asset:` image or a cover's `assetId` (the schema's `ContentImage.assetId`). */
export const ASSET_ID = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * A link or image destination that starts with `asset:`, as written in the source: after `](`, maybe in `<…>`, and
 * with backslash escapes, which Markdown removes from a destination (`asset\:a\_b` is `asset:a_b`). Group 1 is the id
 * as written.
 */
export const MARKDOWN_ASSET = /\]\(\s*<?asset\\?:((?:\\?[A-Za-z0-9._~-])+)/g;

/**
 * The asset ids of the `asset:` images in a Markdown body, in order, without repeats. A superset of what the renderer
 * resolves: it does not parse the Markdown, so an image in a code span counts, and so does a link to `asset:`.
 */
export function markdownAssetIds(body: string): string[] {
  const ids = Array.from(body.matchAll(MARKDOWN_ASSET), (match) => match[1]!.replace(/\\(.)/g, '$1'));
  return [...new Set(ids.filter((id) => ASSET_ID.test(id)))];
}

const stringId = (value: unknown): string[] => (typeof value === 'string' && value !== '' ? [value] : []);

/** The assets a post or project shows: its cover and the `asset:` images in its body. */
export function contentItemAssetIds(item: unknown): string[] {
  if (!isRecord(item)) return [];
  const cover = isRecord(item.coverImage) ? stringId(item.coverImage.assetId) : [];
  return [...cover, ...(typeof item.body === 'string' ? markdownAssetIds(item.body) : [])];
}

/** The site's share image and icon. */
export function siteAssetIds(doc: SiteDocument): string[] {
  const site: unknown = isRecord(doc) ? doc.site : undefined;
  return isRecord(site) ? [...stringId(site.image), ...stringId(site.favicon)] : [];
}

/** A page's share image. */
export function pageAssetIds(page: unknown): string[] {
  return isRecord(page) ? stringId(page.image) : [];
}

const valuesOf = (record: unknown): unknown[] => (isRecord(record) ? Object.values(record) : []);

/**
 * Every asset id the document refers to, whether or not the asset exists: nodes' `assetId` (an image node's), scenes'
 * models and posters, every post's and project's cover and body (drafts too), every page's share image, and the
 * site's share image and icon.
 */
export function referencedAssetIds(doc: SiteDocument): Set<string> {
  const ids = new Set<string>();
  const add = (list: readonly string[]) => list.forEach((id) => ids.add(id));
  for (const node of valuesOf(doc.nodes)) if (isRecord(node) && isRecord(node.properties)) add(stringId(node.properties.assetId));
  for (const scene of valuesOf(doc.scenes)) if (isRecord(scene)) add([...stringId(scene.modelAssetId), ...stringId(scene.posterAssetId)]);
  const content: unknown = doc.content;
  for (const kind of CONTENT_KINDS) {
    const items = isRecord(content) ? content[kind] : undefined;
    if (Array.isArray(items)) items.forEach((item) => add(contentItemAssetIds(item)));
  }
  for (const page of valuesOf(doc.pages)) add(pageAssetIds(page));
  add(siteAssetIds(doc));
  return ids;
}
