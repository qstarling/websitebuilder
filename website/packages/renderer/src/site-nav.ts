/**
 * The site's navigation (`site.nav`) as links: each target resolved to an address on the site, and the link to what is
 * being rendered marked with `aria-current`. The built-in header and footer and `nav` nodes all show it.
 */

import { isRecord, own, type ContentKind } from '@portfolio-blog/document/helpers';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { escapeHtml, sanitizeUrl, tag, withBasePath } from './escape.js';
import { cleanRoute, getListing, siteLink } from './routes.js';
import type { RenderWarning } from './types.js';

/**
 * What is being rendered, for `aria-current`: its route, and the page, the listing page, or the collection a post, tag
 * page or tag index is in (`inListing`).
 */
export interface Current {
  route: string;
  page?: string;
  listing?: ContentKind;
  inListing?: ContentKind;
}

/** A navigation link ready to write. */
export interface NavLink {
  label: string;
  href: string;
  current?: 'page' | 'true';
}

/** Where the links are resolved from, and where their problems are reported. */
export interface NavContext {
  doc: SiteDocument;
  basePath: string;
  current?: Current | undefined;
  warn(warning: RenderWarning): void;
}

const routeKey = (route: string) => cleanRoute(route).toLowerCase();

/** A root-relative address (`/about`), as opposed to another host (`//host`, `/\host`) or a relative one. */
const isRootRelative = (url: string) => url.startsWith('/') && url[1] !== '/' && url[1] !== '\\';

/** Why a link was left out: a warning code, and what to say after the link's label. */
interface Problem {
  code: RenderWarning['code'];
  text: string;
}

function pageLink(label: string, pageId: string, ctx: NavContext): NavLink | Problem {
  const page = own(ctx.doc.pages, pageId);
  if (!isRecord(page) || typeof page.route !== 'string') return { code: 'missing-page', text: `goes to page "${pageId}", which does not exist` };
  return { label, href: siteLink(page.route, ctx.basePath), ...(ctx.current?.page === pageId ? { current: 'page' as const } : {}) };
}

function listingLink(label: string, kind: ContentKind, ctx: NavContext): NavLink | Problem {
  const listing = getListing(ctx.doc, kind);
  if (!listing) return { code: 'missing-page', text: `goes to the ${kind} listing, which does not exist` };
  const current = ctx.current?.listing === kind ? 'page' : ctx.current?.inListing === kind ? 'true' : undefined;
  return { label, href: siteLink(listing.route, ctx.basePath), ...(current ? { current } : {}) };
}

function urlLink(label: string, raw: unknown, ctx: NavContext): NavLink | Problem {
  if (typeof raw === 'string' && raw.trim() === '') return { code: 'invalid-url', text: 'has no address' };
  const url = sanitizeUrl(raw);
  if (url === null) return { code: 'invalid-url', text: 'uses a disallowed address' };
  const here = ctx.current !== undefined && isRootRelative(url) && routeKey(url) === routeKey(ctx.current.route);
  return { label, href: withBasePath(url, ctx.basePath), ...(here ? { current: 'page' as const } : {}) };
}

/** One item of `site.nav` with a label, as a link. */
function link(item: Record<string, unknown>, label: string, ctx: NavContext): NavLink | Problem {
  if (typeof item.page === 'string') return pageLink(label, item.page, ctx);
  if (item.listing === 'posts' || item.listing === 'projects') return listingLink(label, item.listing, ctx);
  if (item.url !== undefined) return urlLink(label, item.url, ctx);
  return { code: 'invalid-node', text: 'has nowhere to go' };
}

/** The links of `site.nav`, in order. Each one that cannot be resolved is left out with a warning about the site. */
export function navLinks(ctx: NavContext, nodeId?: string): NavLink[] {
  const nav = isRecord(ctx.doc.site) && Array.isArray(ctx.doc.site.nav) ? (ctx.doc.site.nav as unknown[]) : [];
  const about = { ...(nodeId === undefined ? {} : { nodeId }), site: true as const };
  return nav.flatMap((item) => {
    if (!isRecord(item) || typeof item.label !== 'string' || item.label === '') {
      ctx.warn({ code: 'invalid-node', message: 'A navigation link without a label was left out.', ...about });
      return [];
    }
    const result = link(item, item.label, ctx);
    if ('href' in result) return [result];
    ctx.warn({ code: result.code, message: `Navigation link "${item.label}" ${result.text}; it was left out.`, ...about });
    return [];
  });
}

/** The `<li>` of each link; with `plain`, each label as text, not a link (for a navigation inside a link block). */
export function navItems(links: readonly NavLink[], plain = false): string {
  return links.map((link) => tag('li', {}, plain ? tag('span', {}, escapeHtml(link.label)) : tag('a', { href: link.href, 'aria-current': link.current }, escapeHtml(link.label)))).join('');
}
