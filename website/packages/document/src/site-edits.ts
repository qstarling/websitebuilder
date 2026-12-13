/**
 * @fileoverview The Site tab's edits of `SiteDocument.site` (the name, the header and footer, the navigation links)
 * and its checks of what they point to. Pure, like `site.ts`, whose rule they keep: nothing empty is left in `site`.
 */

import type { AssetRef, NavItem, Node, SiteDocument, SiteFooter, SiteHeader } from '@portfolio-blog/schema-ts';
import { CONTENT_KINDS, LISTING_FIELD, getContent, type ContentKind } from './content.js';
import { own } from './records.js';
import { getSite, withSite, type NavTarget } from './site.js';

const TARGET_KEYS = ['page', 'listing', 'url'] as const;

export function setSiteName(doc: SiteDocument, name: string): SiteDocument {
  return withSite(doc, { ...getSite(doc), name });
}

/** Sets the site's description, share image or icon (an asset id); empty or `undefined` removes it. */
export function setSiteField(doc: SiteDocument, field: 'description' | 'image' | 'favicon', value: string | undefined): SiteDocument {
  return withSite(doc, { ...getSite(doc), [field]: value });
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

/** A component a header or footer can show: a detached node. */
export function isSiteComponent(doc: SiteDocument, id: string): boolean {
  return own(doc.nodes, id)?.parentId === null;
}

/** Something in `site` that points nowhere, or a `nav` node with no links to show. */
export type SiteReferenceIssue =
  | { kind: 'missing-page'; index: number; label: string }
  | { kind: 'missing-listing'; index: number; label: string }
  | { kind: 'missing-component'; region: 'header' | 'footer'; component: string }
  | { kind: 'empty-nav'; nodeId: string }
  | { kind: 'missing-image'; field: 'image' | 'favicon'; assetId: string }
  | { kind: 'not-an-image'; field: 'image' | 'favicon'; assetId: string }
  | { kind: 'favicon-size'; width: number; height: number };

/** The smallest icon browsers show crisply, in pixels. */
export const MIN_FAVICON_SIZE = 32;

/** A share image or icon that is missing or not an image, and an icon that is not square or under 32 px. */
function imageIssues(doc: SiteDocument): SiteReferenceIssue[] {
  const site = getSite(doc);
  return (['image', 'favicon'] as const).flatMap((field): SiteReferenceIssue[] => {
    const assetId = site[field];
    if (assetId === undefined) return [];
    const asset: AssetRef | undefined = own(doc.assets, assetId);
    if (asset === undefined) return [{ kind: 'missing-image', field, assetId }];
    if (asset.type !== 'image') return [{ kind: 'not-an-image', field, assetId }];
    const { width, height } = asset;
    if (field !== 'favicon' || width === undefined || height === undefined) return [];
    return width === height && width >= MIN_FAVICON_SIZE ? [] : [{ kind: 'favicon-size', width, height }];
  });
}

function navIssues(doc: SiteDocument, nav: readonly NavItem[]): SiteReferenceIssue[] {
  const available = new Set<string>(listings(doc));
  return nav.flatMap((item, index): SiteReferenceIssue[] => {
    if (item.page !== undefined && own(doc.pages, item.page) === undefined) return [{ kind: 'missing-page', index, label: item.label }];
    if (item.listing !== undefined && !available.has(item.listing)) return [{ kind: 'missing-listing', index, label: item.label }];
    return [];
  });
}

/**
 * Links to a missing page or listing, a header or footer component that is missing or not detached, `nav` nodes with
 * an empty navigation, and a share image or icon that is missing, not an image, or (the icon) not square or too small.
 */
export function getSiteReferenceIssues(doc: SiteDocument): SiteReferenceIssue[] {
  const site = getSite(doc);
  const nav = site.nav ?? [];
  const components = (['header', 'footer'] as const).flatMap((region): SiteReferenceIssue[] => {
    const component = site[region]?.component;
    return component === undefined || isSiteComponent(doc, component) ? [] : [{ kind: 'missing-component', region, component }];
  });
  const navNodes = nav.length > 0 ? [] : Object.values(doc.nodes).filter((node: Node) => node.type === 'nav');
  const emptyNavs = navNodes.map((node): SiteReferenceIssue => ({ kind: 'empty-nav', nodeId: node.id }));
  return [...navIssues(doc, nav), ...components, ...emptyNavs, ...imageIssues(doc)];
}
