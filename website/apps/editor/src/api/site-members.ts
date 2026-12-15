/**
 * A site's members in pb-api: reading the site lists them, with the account's own role. Owners add members, change
 * their roles and remove them; any member may leave. A site always keeps an owner (409 last-owner).
 */

import type { ApiClient } from './client';

export type SiteRole = 'owner' | 'editor';

export interface SiteMember {
  username: string;
  role: SiteRole;
}

export interface SiteDetail {
  id: string;
  name: string;
  /** The signed-in account's role. */
  role: SiteRole;
  createdAt: string;
  members: SiteMember[];
}

const sitePath = (site: string) => `/sites/${encodeURIComponent(site)}`;
const memberPath = (site: string, username: string) => `${sitePath(site)}/members/${encodeURIComponent(username)}`;

export async function getSite(api: ApiClient, site: string): Promise<SiteDetail> {
  return (await api.get<SiteDetail>(sitePath(site))).data!;
}

/** Adds a member, or changes their role. */
export async function putMember(api: ApiClient, site: string, username: string, role: SiteRole): Promise<SiteMember> {
  return (await api.request<SiteMember>('PUT', memberPath(site, username), { body: { role } })).data!;
}

export async function removeMember(api: ApiClient, site: string, username: string): Promise<void> {
  await api.request('DELETE', memberPath(site, username));
}

/** Takes the signed-in account out of the site. */
export async function leaveSite(api: ApiClient, site: string): Promise<void> {
  await api.request('POST', `${sitePath(site)}/leave`, { body: {} });
}
