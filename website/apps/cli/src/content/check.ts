/**
 * @fileoverview The checks an imported document passes before anything is written or sent: each changed item against
 * the schema, unique ids, every route (drafts too) against the publisher's rules and every other route, tags, images,
 * the whole document, and finally a dry publish, whose route errors also catch clashes with generated tag pages.
 */

import {
  CONTENT_KINDS,
  LISTING_FIELD,
  contentItemAssetIds,
  getContent,
  getContentItemErrors,
  getDocumentErrors,
  isLocalUrl,
  routeKey,
  type ContentItem,
  type ContentKind,
  type SiteDocument,
} from '@portfolio-blog/document';
import { publishSite, routeToPath, type PublishIssueCode } from '@portfolio-blog/publisher';
import { markdownImageUrls, tagIndexRoute, tagRoute, tagSlug } from '@portfolio-blog/renderer';
import type { Issue, Issues } from './codec.js';
import { NOUN, itemKey } from './layout.js';

/** An item that came from a file: where to point at it. */
export interface Located {
  kind: ContentKind;
  id: string;
  path: string;
  lines: Readonly<Record<string, number>>;
}

/** The publisher's errors that are about routes, which an import can cause. */
const PUBLISH_ERRORS: ReadonlySet<PublishIssueCode> = new Set(['invalid-route', 'duplicate-route', 'path-conflict']);

/** Says where an issue is: the item's file and key line, or `<kind>/<id>` for an item without a file here. */
function locator(files: readonly Located[]) {
  const byItem = new Map(files.map((file) => [itemKey(file.kind, file.id), file]));
  return (kind: ContentKind, id: string, key?: string): Pick<Issue, 'path' | 'line'> => {
    const file = byItem.get(itemKey(kind, id));
    const line = key === undefined ? undefined : file?.lines[key];
    return { path: file?.path ?? itemKey(kind, id), ...(line === undefined ? {} : { line }) };
  };
}

/**
 * Ids are unique per collection; every route is valid and used once, drafts' too, and none is a tag page's that the
 * items which are or will be published generate. Clashes are told at changed items when they can be.
 */
function checkRoutes(doc: SiteDocument, touched: ReadonlySet<string>, at: ReturnType<typeof locator>, errors: Issue[]): void {
  const content = getContent(doc);
  const owners = new Map<string, string>();
  for (const page of Object.values(doc.pages)) owners.set(routeKey(page.route), `page "${page.id}"`);
  for (const kind of CONTENT_KINDS) {
    const listing = content[LISTING_FIELD[kind]];
    if (listing) owners.set(routeKey(listing.route), `the ${NOUN[kind]} listing`);
    const tags = content[kind].filter((item) => item.publishedAt != null).flatMap((item) => (item.tags ?? []).map((tag) => tagSlug(tag.trim())));
    if (listing && routeToPath(listing.route).ok) {
      for (const slug of new Set(tags.filter(Boolean))) {
        owners.set(routeKey(tagIndexRoute(listing.route)), `the ${NOUN[kind]} tag index`);
        owners.set(routeKey(tagRoute(listing.route, slug)), `the page of the ${NOUN[kind]} tag "${slug}"`);
      }
    }
    const ids = new Set<string>();
    for (const { id } of content[kind]) {
      if (ids.has(id)) errors.push({ ...at(kind, id, 'id'), code: 'duplicate-id', message: `two ${kind} have the id "${id}"` });
      ids.add(id);
    }
  }
  const items = CONTENT_KINDS.flatMap((kind) => content[kind].map((item) => ({ kind, item, changed: touched.has(itemKey(kind, item.id)) })));
  for (const { kind, item } of items.sort((a, b) => Number(a.changed) - Number(b.changed))) {
    const result = routeToPath(item.route);
    const owner = owners.get(routeKey(item.route));
    if (!result.ok) errors.push({ ...at(kind, item.id, 'route'), code: 'invalid-route', message: `"${item.route}": ${result.reason}` });
    else if (owner) errors.push({ ...at(kind, item.id, 'route'), code: 'duplicate-route', message: `"${item.route}" is also ${owner}` });
    else owners.set(routeKey(item.route), `${NOUN[kind]} "${item.id}"`);
  }
}

function checkTags(item: ContentItem, spellings: ReadonlyMap<string, ReadonlySet<string>>, where: Pick<Issue, 'path' | 'line'>, issues: Issues): void {
  const names = new Set<string>();
  const slugs = new Map<string, string>();
  for (const tag of item.tags ?? []) {
    const name = tag.trim();
    const slug = tagSlug(name);
    if (name === '') issues.errors.push({ ...where, code: 'empty-tag', message: 'a tag is empty' });
    else if (names.has(name)) issues.errors.push({ ...where, code: 'duplicate-tag', message: `the tag "${name}" is given twice` });
    else if (slug === '') issues.warnings.push({ ...where, code: 'tag-without-page', message: `the tag "${name}" has no letters or digits, so it gets no page` });
    else if (slugs.has(slug)) issues.warnings.push({ ...where, code: 'tag-shares-page', message: `the tags "${slugs.get(slug)}" and "${name}" share one page` });
    else {
      const variants = [...(spellings.get(slug) ?? [])].filter((other) => other !== name);
      if (variants.length > 0) {
        issues.warnings.push({ ...where, code: 'tag-variants', message: `the tag "${name}" shares its page with "${variants.join('", "')}" on other items` });
      }
    }
    names.add(name);
    if (slug !== '' && !slugs.has(slug)) slugs.set(slug, name);
  }
}

/** Every spelling of each tag slug in a collection. */
function tagSpellings(items: readonly ContentItem[]): Map<string, Set<string>> {
  const spellings = new Map<string, Set<string>>();
  for (const name of items.flatMap((item) => (item.tags ?? []).map((tag) => tag.trim()))) {
    const slug = tagSlug(name);
    if (slug !== '') spellings.set(slug, (spellings.get(slug) ?? new Set()).add(name));
  }
  return spellings;
}

function checkImages(doc: SiteDocument, item: ContentItem, at: (key?: string) => Pick<Issue, 'path' | 'line'>, issues: Issues): void {
  const cover = item.coverImage as { assetId?: string; url?: string } | undefined;
  for (const id of new Set(contentItemAssetIds(item))) {
    const where = at(id === cover?.assetId ? 'coverImage' : undefined);
    const asset = doc.assets?.[id];
    if (!asset) issues.errors.push({ ...where, code: 'missing-asset', message: `the image asset:${id} is not in the document's assets` });
    else if (asset.type !== 'image') issues.errors.push({ ...where, code: 'not-image', message: `asset:${id} is a ${asset.type}, not an image` });
  }
  const images = markdownImageUrls(item.body).map((url): [url: string, key?: string] => [url.trim()]);
  if (cover?.url !== undefined) images.push([cover.url, 'coverImage']);
  for (const [url, key] of images) {
    if (/^asset\\?:/i.test(url)) continue;
    const where = at(key);
    if (!/^https?:\/\//i.test(url)) {
      issues.errors.push({ ...where, code: 'local-image', message: `the image "${url}" is not online: upload it in the editor, then write asset:<id>` });
    } else if (isLocalUrl(url)) {
      issues.warnings.push({ ...where, code: 'local-url', message: `the image ${url} is on this computer, which visitors cannot reach` });
    } else if (/^http:/i.test(url)) {
      issues.warnings.push({ ...where, code: 'insecure-image', message: `the image ${url} is not https` });
    }
  }
}

/**
 * Checks `doc` after an import. Items in `files` (the ones the import changed or added) get every check; the
 * document as a whole gets the id, route, schema and publish checks.
 */
export function checkContent(doc: SiteDocument, files: readonly Located[]): Issues {
  const issues: Issues = { errors: [], warnings: [] };
  const at = locator(files);
  const content = getContent(doc);
  const changed = files.flatMap(({ kind, id }) => content[kind].filter((item) => item.id === id).map((item) => ({ kind, item })));
  for (const { kind, item } of changed) {
    for (const issue of getContentItemErrors(item)) {
      const key = issue.path.split('/')[1];
      issues.errors.push({ ...at(kind, item.id, key), code: 'invalid-item', message: `${key ?? 'the item'}: ${issue.message}` });
    }
  }
  // The checks below read the fields, so they need them to have the schema's types.
  if (issues.errors.length > 0) return issues;
  const spellings = new Map(CONTENT_KINDS.map((kind) => [kind, tagSpellings(content[kind])]));
  for (const { kind, item } of changed) {
    checkTags(item, spellings.get(kind)!, at(kind, item.id, 'tags'), issues);
    checkImages(doc, item, (key) => at(kind, item.id, key), issues);
  }
  const touched = new Set(files.map((file) => itemKey(file.kind, file.id)));
  checkRoutes(doc, touched, at, issues.errors);
  if (issues.errors.length > 0) return issues;
  for (const issue of getDocumentErrors(doc)) issues.errors.push({ path: 'document', code: 'invalid-document', message: `${issue.path || '/'}: ${issue.message}` });
  if (issues.errors.length > 0) return issues;
  // Its route errors may be about a generated page (a tag's), so they are kept even when no item is named.
  const result = publishSite(doc);
  for (const issue of result.errors) {
    if (!PUBLISH_ERRORS.has(issue.code)) continue;
    const where = issue.collection && issue.contentId !== undefined ? at(issue.collection, issue.contentId) : { path: 'document' };
    issues.errors.push({ ...where, code: issue.code, message: issue.message });
  }
  // Its warnings about the changed items; `scheduled` is in the list of changes already.
  for (const issue of result.warnings) {
    if (issue.code === 'scheduled' || !issue.collection || !touched.has(itemKey(issue.collection, issue.contentId!))) continue;
    issues.warnings.push({ ...at(issue.collection, issue.contentId!), code: issue.code, message: issue.message });
  }
  return issues;
}
