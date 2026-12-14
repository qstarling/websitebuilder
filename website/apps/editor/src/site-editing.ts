/**
 * The Site tab's model (`SitePanel.tsx`): what a navigation link's "Links to" select offers and means, which link
 * "Add link" and "Add all pages" add, and the notes about links and components that point nowhere. The edits themselves
 * are the document package's (`site-edits.ts`). Loaded with the tab, so none of it is in the editor's first chunk.
 */

import {
  LISTING_FIELD,
  MIN_FAVICON_SIZE,
  addNavItem,
  addNodeToParent,
  createUniqueId,
  getContent,
  getSite,
  getSiteReferenceIssues,
  navTargets,
  setFooter,
  setHeader,
  type NavItem,
  type NavTarget,
  type Node,
  type SiteDocument,
  type SiteFooter,
  type SiteHeader,
  type SiteReferenceIssue,
} from '@portfolio-blog/document';
import { listComponents } from './components';
import { idInUse } from './editor-state';
import { breakpointList } from './layout-editing';

/** The "Links to" option for an address of the user's own. */
export const ADDRESS_OPTION = 'url';

/** The address a link starts with when "Another address…" is picked: empty, with a placeholder, until one is typed. */
const NEW_ADDRESS = '';

/** The Address field's placeholder. */
export const ADDRESS_PLACEHOLDER = 'https://… or /page';

/** A select option's value for a target: `page:<id>`, `listing:<kind>`, or {@link ADDRESS_OPTION}. */
export function targetValue(target: Partial<Record<'page' | 'listing' | 'url', string>>): string {
  if (target.page !== undefined) return `page:${target.page}`;
  if (target.listing !== undefined) return `listing:${target.listing}`;
  return ADDRESS_OPTION;
}

/** The "Links to" options: pages by title, the listings that exist, then another address. */
export function targetOptions(doc: SiteDocument): { value: string; label: string }[] {
  return [...navTargets(doc).map(({ label, target }) => ({ value: targetValue(target), label })), { value: ADDRESS_OPTION, label: 'Another address…' }];
}

/** The target an option stands for; for another address, the link's own address if it has one. */
export function targetFor(value: string, item?: NavItem): NavTarget {
  if (value.startsWith('page:')) return { page: value.slice('page:'.length) };
  if (value === 'listing:posts' || value === 'listing:projects') return { listing: value.slice('listing:'.length) as 'posts' | 'projects' };
  return { url: item?.url ?? NEW_ADDRESS };
}

/** The most characters a link's label has (the schema's `NavItem.label`). */
const MAX_LABEL = 80;

/**
 * What a new link to `target` is called: the page's title, or the listing's, cut to {@link MAX_LABEL} characters
 * (whole characters, as the schema counts them, so an emoji is never split) so the link is valid.
 */
function labelFor(doc: SiteDocument, target: NavTarget): string {
  const title = 'page' in target ? doc.pages[target.page]?.title || 'Page'
    : 'listing' in target ? getContent(doc)[LISTING_FIELD[target.listing]]?.title || 'Listing'
    : 'Link';
  const characters = Array.from(title);
  return characters.length <= MAX_LABEL ? title : characters.slice(0, MAX_LABEL).join('');
}

const linked = (doc: SiteDocument) => new Set((getSite(doc).nav ?? []).map((item) => targetValue(item)));

/** Pages (in the document's order, so the home page usually comes first) and then listings no link goes to yet. */
function unlinkedTargets(doc: SiteDocument): NavTarget[] {
  const taken = linked(doc);
  const pages = Object.keys(doc.pages).map((page): NavTarget => ({ page }));
  const listings = navTargets(doc).map(({ target }) => target).filter((target) => 'listing' in target);
  return [...pages, ...listings].filter((target) => !taken.has(targetValue(target)));
}

/** The link "Add link" adds: to the first page (or listing) not linked yet, or else to an address. */
export function newNavItem(doc: SiteDocument): NavItem {
  const target = unlinkedTargets(doc)[0] ?? { url: NEW_ADDRESS };
  return { label: labelFor(doc, target), ...target } as NavItem;
}

/** The pages no link goes to yet; "Add all pages" adds a link to each. */
export function unlinkedPages(doc: SiteDocument): NavTarget[] {
  return unlinkedTargets(doc).filter((target) => 'page' in target);
}

/** `doc` with a link to every page not linked yet, at the end, in the document's order. */
export function addAllPages(doc: SiteDocument): SiteDocument {
  return unlinkedPages(doc).reduce((next, target) => addNavItem(next, { label: labelFor(doc, target), ...target } as NavItem), doc);
}

const IMAGE_FIELD = { image: 'share image', favicon: 'icon' } as const;

function issueNote(issue: SiteReferenceIssue): string {
  switch (issue.kind) {
    case 'missing-page':
      return `“${issue.label}” no longer exists; this link is left out.`;
    case 'missing-listing':
      return `“${issue.label}” goes to a listing the site no longer has; this link is left out.`;
    case 'missing-component':
      return `The ${issue.region}’s component was deleted, so the site has no ${issue.region}. Pick another component, or show the built-in ${issue.region}.`;
    case 'empty-nav':
      return 'A navigation element has no links to show yet. Add some below.';
    case 'missing-image':
      return `The ${IMAGE_FIELD[issue.field]} is no longer in this site, so pages have none. Choose another image.`;
    case 'not-an-image':
      return `The ${IMAGE_FIELD[issue.field]} is not an image, so pages have none. Choose an image.`;
    case 'favicon-size':
      return `The icon is ${issue.width}×${issue.height} px; browsers show a square one of at least ${MIN_FAVICON_SIZE}×${MIN_FAVICON_SIZE} px best.`;
  }
}

/** What the Site tab says about the site: links and components that point nowhere, and what custom regions cannot do. */
export function siteNotes(doc: SiteDocument): string[] {
  const site = getSite(doc);
  const custom = site.header?.component !== undefined || site.footer?.component !== undefined;
  return [...getSiteReferenceIssues(doc).map(issueNote), ...(custom ? ['Animations in the header and footer do not play yet.'] : [])];
}

/** What a header or footer shows: nothing, the built-in one, or a component. */
export type RegionMode = 'none' | 'built-in' | 'custom';

export type SiteRegion = 'header' | 'footer';

export function regionMode(settings: { component?: string } | undefined): RegionMode {
  if (settings === undefined) return 'none';
  return settings.component === undefined ? 'built-in' : 'custom';
}

const setRegion = (doc: SiteDocument, region: SiteRegion, settings: SiteHeader | undefined) =>
  region === 'header' ? setHeader(doc, settings) : setFooter(doc, settings);

/**
 * `doc` with the header or footer showing `mode`. Custom keeps the component it showed, or else shows the first one
 * (unchanged without components); built-in starts empty when it was a component.
 */
export function withRegionMode(doc: SiteDocument, region: SiteRegion, mode: RegionMode): SiteDocument {
  const settings = getSite(doc)[region];
  if (mode === regionMode(settings)) return doc;
  if (mode === 'none') return setRegion(doc, region, undefined);
  if (mode === 'built-in') return setRegion(doc, region, {});
  const component = listComponents(doc)[0]?.id;
  return component === undefined ? doc : setRegion(doc, region, { component });
}

/** `doc` with the header or footer showing component `id`. */
export const withRegionComponent = (doc: SiteDocument, region: SiteRegion, id: string): SiteDocument => setRegion(doc, region, { component: id });

/** `doc` with the built-in footer's text or navigation changed; empty text and an unrepeated navigation are left out. */
export function editFooter(doc: SiteDocument, patch: { text?: string; nav?: boolean }): SiteDocument {
  const { component: _component, ...footer } = { ...getSite(doc).footer, ...patch };
  const kept = Object.entries(footer).filter(([, value]) => value !== '' && value !== false && value !== undefined);
  return setFooter(doc, Object.fromEntries(kept) as SiteFooter);
}

/**
 * A component for a custom site header, made from the built-in one: a row with the site's name as a heading at one end
 * and its navigation at the other.
 */
export function createHeaderComponent(doc: SiteDocument): { document: SiteDocument; id: string } {
  const id = createUniqueId('header', (candidate) => idInUse(doc, candidate));
  const breakpoint = breakpointList()[0]?.name ?? 'base';
  const root: Node = {
    id,
    type: 'container',
    parentId: null,
    properties: { label: 'Site header' },
    flow: [{ breakpoint, direction: 'row', justify: 'space-between', gap: 16 }],
  };
  const name = getSite(doc).name?.trim() || 'Site name';
  const heading = addNodeToParent({ ...doc, nodes: { ...doc.nodes, [id]: root } }, id, 'heading', { text: name, level: 2 });
  return { document: addNodeToParent(heading.document, id, 'nav').document, id };
}
