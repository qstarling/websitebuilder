/**
 * Posts, projects, listings and tag pages (`content.ts`) as complete HTML documents, as the publisher writes them. Apart
 * from `content.ts` so that the head they write (`head.ts`) stays out of a bundle that only renders fragments, like the
 * editor's previews.
 */

import type { ContentKind } from '@portfolio-blog/document/helpers';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { collectTags, items, renderContentItem, renderContentListing, renderTagIndex, renderTagPage, tagPageTitle } from './content.js';
import { documentMeta, type HeadSubject } from './head.js';
import { moduleScripts, parseNow, wrapHtmlDocument, type HtmlDocumentOptions } from './render.js';
import { getListing } from './routes.js';
import type { RenderResult } from './types.js';

/**
 * A content page as a complete HTML document, with the scene or puzzle runtime's boot script when its header or footer
 * shows a 3D scene or a locked block. `subject` is only read when the page rendered.
 */
function contentDocument(doc: SiteDocument, result: RenderResult, options: HtmlDocumentOptions, subject: () => HeadSubject): RenderResult {
  if (result.html === '') return result;
  return wrapHtmlDocument(result, { lang: options.lang ?? 'en', feed: options.feed, moduleScripts: moduleScripts(result, options), ...documentMeta(doc, subject(), options) });
}

/** `renderContentItem` as a complete HTML document; the excerpt becomes the meta description. */
export function renderContentItemDocument(
  doc: SiteDocument,
  kind: ContentKind,
  id: string,
  options: HtmlDocumentOptions = {},
): RenderResult {
  return contentDocument(doc, renderContentItem(doc, kind, id, options), options, () => {
    const item = items(doc, kind).find((candidate) => candidate.id === id)!;
    return { title: String(item.title ?? ''), description: item.excerpt, type: 'article', cover: item.coverImage, publishedAt: item.publishedAt };
  });
}

/** `renderContentListing` as a complete HTML document. */
export function renderContentListingDocument(doc: SiteDocument, kind: ContentKind, options: HtmlDocumentOptions = {}): RenderResult {
  return contentDocument(doc, renderContentListing(doc, kind, options), options, () => {
    const listing = getListing(doc, kind)!;
    return { title: String(listing.title ?? ''), description: listing.description, type: 'website' };
  });
}

/** `renderTagPage` as a complete HTML document. */
export function renderTagPageDocument(doc: SiteDocument, kind: ContentKind, slug: string, options: HtmlDocumentOptions = {}): RenderResult {
  return contentDocument(doc, renderTagPage(doc, kind, slug, options), options, () => {
    const entry = collectTags(doc, kind, parseNow(options.now)).find((candidate) => candidate.slug === slug)!;
    return { title: tagPageTitle(kind, entry.name), type: 'website' };
  });
}

/** `renderTagIndex` as a complete HTML document. */
export function renderTagIndexDocument(doc: SiteDocument, kind: ContentKind, options: HtmlDocumentOptions = {}): RenderResult {
  return contentDocument(doc, renderTagIndex(doc, kind, options), options, () => ({
    title: `Tags · ${String(getListing(doc, kind)!.title ?? '')}`,
    type: 'website',
  }));
}
