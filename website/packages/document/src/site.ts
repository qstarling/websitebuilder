/**
 * @fileoverview The site's shared parts (`SiteDocument.site`): its name, its navigation, and the header and footer
 * put around every page, post, listing and tag page. This module reads them and keeps them pointing somewhere when a
 * page or a component is deleted; `site-edits.ts` has the Site tab's edits, apart so that an editor can load them
 * with that tab.
 *
 * Every helper is pure and returns a new document. A `site` left with nothing in it is removed, so a document stays
 * byte-identical until the user sets something.
 */

import type { Site, SiteDocument } from '@portfolio-blog/schema-ts';
import type { ContentKind } from './content.js';

/** Where a navigation link goes: a page of the document, a collection's listing page, or an address. */
export type NavTarget = { page: string } | { listing: ContentKind } | { url: string };

/** The document's site settings; empty when it has none. */
export function getSite(doc: SiteDocument): Site {
  return doc.site ?? {};
}

/** `doc` with `site`, leaving out fields that are unset or empty, and `site` itself when nothing is left. */
export function withSite(doc: SiteDocument, site: Site): SiteDocument {
  const kept = Object.entries(site).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0));
  const { site: _old, ...rest } = doc;
  return kept.length === 0 ? rest : { ...rest, site: Object.fromEntries(kept) as Site };
}

/** `doc` without the links to `pageId`, for when the page is deleted. */
export function withoutPageInNav(doc: SiteDocument, pageId: string): SiteDocument {
  const nav = getSite(doc).nav;
  if (nav === undefined || !nav.some((item) => item.page === pageId)) return doc;
  return withSite(doc, { ...getSite(doc), nav: nav.filter((item) => item.page !== pageId) });
}

/** `doc` with a header or footer that shows `componentId` back to the built-in one, for when the component is deleted. */
export function withoutSiteComponent(doc: SiteDocument, componentId: string): SiteDocument {
  const site = getSite(doc);
  const builtIn = <T extends { component?: string }>(region: T | undefined): T | undefined => {
    if (region?.component !== componentId) return region;
    const { component: _component, ...rest } = region;
    return rest as T;
  };
  const header = builtIn(site.header);
  const footer = builtIn(site.footer);
  return header === site.header && footer === site.footer ? doc : withSite(doc, { ...site, header, footer });
}
