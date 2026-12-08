/**
 * @fileoverview The site's shared parts (`SiteDocument.site`): its name, its navigation, and the header and footer
 * put around every page, post, listing and tag page.
 *
 * Every helper is pure and returns a new document. A `site` left with nothing in it is removed, so a document stays
 * byte-identical until the user sets something.
 */

import type { NavItem, Node, Site, SiteDocument, SiteFooter, SiteHeader } from '@portfolio-blog/schema-ts';
import { CONTENT_KINDS, LISTING_FIELD, getContent, type ContentKind } from './content.js';
import { own } from './records.js';

/** Where a navigation link goes: a page of the document, a collection's listing page, or an address. */
export type NavTarget = { page: string } | { listing: ContentKind } | { url: string };

const TARGET_KEYS = ['page', 'listing', 'url'] as const;

/** The document's site settings; empty when it has none. */
export function getSite(doc: SiteDocument): Site {
  return doc.site ?? {};
}

/** `doc` with `site`, leaving out fields that are unset or empty, and `site` itself when nothing is left. */
function withSite(doc: SiteDocument, site: Site): SiteDocument {
  const kept = Object.entries(site).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0));
  const { site: _old, ...rest } = doc;
  return kept.length === 0 ? rest : { ...rest, site: Object.fromEntries(kept) as Site };
}

export function setSiteName(doc: SiteDocument, name: string): SiteDocument {
  return withSite(doc, { ...getSite(doc), name });
}

/** Sets the header (`{}` for the built-in one), or with `undefined` removes it. */
export function setHeader(doc: SiteDocument, header: SiteHeader | undefined): SiteDocument {
  return withSite(doc, { ...getSite(doc), header });
}

/** Sets the footer (`{}` or `{ text }` for the built-in one), or with `undefined` removes it. */
export function setFooter(doc: SiteDocument, footer: SiteFooter | undefined): SiteDocument {
  return withSite(doc, { ...getSite(doc), footer });
}

function withNav(doc: SiteDocument, nav: NavItem[]): SiteDocument {
  return withSite(doc, { ...getSite(doc), nav });
}

/** Adds a link at `index` (default: the end). */
export function addNavItem(doc: SiteDocument, item: NavItem, index?: number): SiteDocument {
  const nav = [...(getSite(doc).nav ?? [])];
  nav.splice(index ?? nav.length, 0, item);
  return withNav(doc, nav);
}

/** Changes a link's label or target. Setting a target clears the other two. Out of range, nothing changes. */
export function updateNavItem(doc: SiteDocument, index: number, patch: Partial<Record<'label' | 'page' | 'listing' | 'url', string>>): SiteDocument {
  const nav = getSite(doc).nav ?? [];
  const item = nav[index];
  if (item === undefined) return doc;
  const retargeted = TARGET_KEYS.some((key) => patch[key] !== undefined);
  const base: Record<string, unknown> = retargeted ? { label: item.label } : { ...item };
  const next = { ...base, ...patch } as NavItem;
  return withNav(doc, nav.map((entry, i) => (i === index ? next : entry)));
}

/** Moves the link at `from` to `to`. Out of range, nothing changes. */
export function moveNavItem(doc: SiteDocument, from: number, to: number): SiteDocument {
  const nav = [...(getSite(doc).nav ?? [])];
  if (from === to || nav[from] === undefined || nav[to] === undefined) return doc;
  const [item] = nav.splice(from, 1);
  nav.splice(to, 0, item!);
  return withNav(doc, nav);
}

export function removeNavItem(doc: SiteDocument, index: number): SiteDocument {
  const nav = getSite(doc).nav ?? [];
  return index in nav ? withNav(doc, nav.filter((_, i) => i !== index)) : doc;
}

/** The listing pages the document has. */
function listings(doc: SiteDocument): ContentKind[] {
  const content = getContent(doc);
  return CONTENT_KINDS.filter((kind) => content[LISTING_FIELD[kind]] !== undefined);
}

const LISTING_LABEL: Readonly<Record<ContentKind, string>> = { posts: 'Blog listing', projects: 'Projects listing' };

/** What a link can go to, for a select: the pages by title, then the listings that exist. */
export function navTargets(doc: SiteDocument): { label: string; target: NavTarget }[] {
  const pages = Object.entries(doc.pages)
    .map(([id, page]) => ({ label: page.title || page.route, target: { page: id } }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en'));
  return [...pages, ...listings(doc).map((kind) => ({ label: LISTING_LABEL[kind], target: { listing: kind } }))];
}

/** `doc` without the links to `pageId`, for when the page is deleted. */
export function withoutPageInNav(doc: SiteDocument, pageId: string): SiteDocument {
  const nav = getSite(doc).nav;
  if (nav === undefined || !nav.some((item) => item.page === pageId)) return doc;
  return withNav(doc, nav.filter((item) => item.page !== pageId));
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

/** A component a header or footer can show: a detached node. */
export function isSiteComponent(doc: SiteDocument, id: string): boolean {
  return own(doc.nodes, id)?.parentId === null;
}

/** Something in `site` that points nowhere, or a `nav` node with no links to show. */
export type SiteReferenceIssue =
  | { kind: 'missing-page'; index: number; label: string }
  | { kind: 'missing-listing'; index: number; label: string }
  | { kind: 'missing-component'; region: 'header' | 'footer'; component: string }
  | { kind: 'empty-nav'; nodeId: string };

function navIssues(doc: SiteDocument, nav: readonly NavItem[]): SiteReferenceIssue[] {
  const available = new Set<string>(listings(doc));
  return nav.flatMap((item, index): SiteReferenceIssue[] => {
    if (item.page !== undefined && own(doc.pages, item.page) === undefined) return [{ kind: 'missing-page', index, label: item.label }];
    if (item.listing !== undefined && !available.has(item.listing)) return [{ kind: 'missing-listing', index, label: item.label }];
    return [];
  });
}

/** Links to a missing page or listing, a header or footer component that is missing or not detached, and `nav` nodes with an empty navigation. */
export function getSiteReferenceIssues(doc: SiteDocument): SiteReferenceIssue[] {
  const site = getSite(doc);
  const nav = site.nav ?? [];
  const components = (['header', 'footer'] as const).flatMap((region): SiteReferenceIssue[] => {
    const component = site[region]?.component;
    return component === undefined || isSiteComponent(doc, component) ? [] : [{ kind: 'missing-component', region, component }];
  });
  const navNodes = nav.length > 0 ? [] : Object.values(doc.nodes).filter((node: Node) => node.type === 'nav');
  return [...navIssues(doc, nav), ...components, ...navNodes.map((node): SiteReferenceIssue => ({ kind: 'empty-nav', nodeId: node.id }))];
}
