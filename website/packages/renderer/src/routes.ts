/** Where a document's pages and listings are served, as the publisher writes them. */

import { LISTING_FIELD, isRecord, type ContentKind } from '@portfolio-blog/document/helpers';
import type { ContentListing, SiteDocument } from '@portfolio-blog/schema-ts';
import { withBasePath } from './escape.js';

/** `/blog//post/` -> `/blog/post`: the route as the publisher serves it. */
export function cleanRoute(route: string): string {
  return `/${route.split('/').filter(Boolean).join('/')}`;
}

/** A link to `route` on the site, with the base path in front. */
export function siteLink(route: string, basePath: string): string {
  return withBasePath(cleanRoute(route), basePath);
}

/** A collection's listing settings, or undefined when it has no listing page. */
export function getListing(doc: SiteDocument, kind: ContentKind): ContentListing | undefined {
  const listing = isRecord(doc.content) ? (doc.content as Record<string, unknown>)[LISTING_FIELD[kind]] : undefined;
  return isRecord(listing) && typeof listing.route === 'string' ? (listing as unknown as ContentListing) : undefined;
}
