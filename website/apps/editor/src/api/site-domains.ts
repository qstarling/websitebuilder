/**
 * A site's custom domains in pb-api: each is claimed, then verified by a TXT record its owner adds, and served by
 * pb-host once verified. Members may read them; only owners change them.
 */

import type { ApiClient } from './client';

/** Why the last check of a domain failed. */
export type DomainProblem = 'txt-missing' | 'txt-mismatch' | 'dns-unavailable' | 'in-use';

export interface DomainView {
  /** The ASCII form (an A-label), which addresses and DNS use. */
  domain: string;
  /** The form people read, which differs for an international name. */
  displayDomain: string;
  status: 'pending' | 'verified' | 'lapsed';
  /** The site's first verified domain, which pb-host names it by. */
  primary: boolean;
  txt: { name: string; value: string };
  /** What the server says to point the domain at, if it says. */
  target: { cname?: string; addresses?: string[] };
  createdAt: string;
  verifiedAt: string | null;
  checkedAt: string | null;
  /** Since when a verified domain's record has been missing. */
  failingSince: string | null;
  lapsedAt: string | null;
  problem: DomainProblem | null;
}

const domainsPath = (site: string) => `/sites/${encodeURIComponent(site)}/domains`;
const domainPath = (site: string, domain: string) => `${domainsPath(site)}/${encodeURIComponent(domain)}`;

export async function listDomains(api: ApiClient, site: string): Promise<DomainView[]> {
  return (await api.get<{ items: DomainView[] }>(domainsPath(site))).data?.items ?? [];
}

export async function addDomain(api: ApiClient, site: string, domain: string): Promise<DomainView> {
  return (await api.request<DomainView>('POST', domainsPath(site), { body: { domain } })).data!;
}

/** Looks for the domain's TXT record now. */
export async function verifyDomain(api: ApiClient, site: string, domain: string): Promise<DomainView> {
  return (await api.request<DomainView>('POST', `${domainPath(site, domain)}/verify`, { body: {} })).data!;
}

export async function removeDomain(api: ApiClient, site: string, domain: string): Promise<void> {
  await api.request('DELETE', domainPath(site, domain));
}
