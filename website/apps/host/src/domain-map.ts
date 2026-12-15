/**
 * The custom domains pb-api has verified, `{ "items": [{ "domain", "site" }] }` with each site's primary domain first,
 * read from pb-api (`GET /api/v1/host/domains`) or a file and kept current (see watched-text.ts).
 */

import { isDomainName, isSiteName } from './names.js';
import { watchFile, watchUrl, type UrlOptions, type Watched } from './watched-text.js';

export interface DomainMap {
  /** Domain to site, in the map's order: a site's first domain is its primary one. */
  readonly sites: ReadonlyMap<string, string>;
  /** Entries skipped: not a domain name and a site name, or a domain listed twice. */
  readonly rejected: number;
}

/** Where the host gets the domain map from at each request. */
export interface DomainSource {
  current(): DomainMap;
  reloadFailures(): number;
}

export const isUrlSource = (source: string): boolean => /^https?:\/\//i.test(source);

const EMPTY: DomainMap = { sites: new Map(), rejected: 0 };

/** Reads a domain map, skipping entries it cannot use; throws when the text is not a map at all. */
export function parseDomainMap(text: string): DomainMap {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('The domain map is not JSON.');
  }
  const items = (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error('The domain map needs an "items" list.');
  const sites = new Map<string, string>();
  for (const item of items as unknown[]) {
    const { domain, site } = (item ?? {}) as { domain?: unknown; site?: unknown };
    if (isDomainName(domain) && isSiteName(site) && !sites.has(domain)) sites.set(domain, site);
  }
  return { sites, rejected: items.length - sites.size };
}

/** Reads the domain map from a URL or a file, then keeps it current. A file must be readable at the start. */
export async function watchDomains(source: string, options: UrlOptions): Promise<Watched<DomainMap>> {
  return isUrlSource(source) ? watchUrl(source, parseDomainMap, EMPTY, options) : watchFile('the domain map', source, parseDomainMap, options);
}
