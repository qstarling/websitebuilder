/**
 * pb-api's API tokens (the CLI's and automation's credentials), CLI logins waiting for approval, and the account's
 * sites and the deploy and upload tokens issued for them. Part of the account code, loaded only with pb-api.
 */

import type { ApiClient } from './api/client';
import type { AccountHosting, AccountSite, DeployAccess } from './account-hosting';

export const SCOPES = [
  { id: 'deploy', label: 'Deploy previews' },
  { id: 'promote', label: 'Make deploys live (owners only)' },
  { id: 'projects:read', label: 'Read projects' },
  { id: 'projects:write', label: 'Change projects’ content (pb push)' },
] as const;

/** The scopes among `ids` that pb-api knows, each once, in `SCOPES`' order: the ones `pb login --scope` asked for. */
export const knownScopes = (ids: readonly string[]): string[] => SCOPES.map((scope) => scope.id).filter((id) => ids.includes(id));

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  allSites: boolean;
  sites: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

/** What a token may do: its scopes, and its sites or all of them. */
export interface Grant {
  scopes: string[];
  sites: string[];
  allSites: boolean;
}

export interface PendingLogin {
  userCode: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  ipPrefix: string;
}

/** A grant as pb-api takes it: its scopes, and its sites or all of them. */
const grantBody = (grant: Grant) => ({ scopes: grant.scopes, ...(grant.allSites ? { allSites: true } : { sites: grant.sites }) });

export async function listSites(api: ApiClient): Promise<AccountSite[]> {
  return (await api.get<{ items: AccountSite[] }>('/sites')).data?.items ?? [];
}

export async function createSite(api: ApiClient, name: string): Promise<AccountSite> {
  return (await api.request<AccountSite>('POST', '/sites', { body: { name } })).data!;
}

export async function listTokens(api: ApiClient): Promise<ApiToken[]> {
  return (await api.get<{ items: ApiToken[] }>('/account/tokens')).data?.items ?? [];
}

/** Makes a token; its secret is in the answer, and only there. */
export async function createToken(api: ApiClient, name: string, grant: Grant, expiresInDays: number): Promise<{ token: string; apiToken: ApiToken }> {
  const body = { name, expiresInDays, ...grantBody(grant) };
  return (await api.request<{ token: string; apiToken: ApiToken }>('POST', '/account/tokens', { body })).data!;
}

export async function revokeToken(api: ApiClient, id: string): Promise<void> {
  await api.request('DELETE', `/account/tokens/${encodeURIComponent(id)}`);
}

export async function getPendingLogin(api: ApiClient, code: string): Promise<PendingLogin> {
  return (await api.get<PendingLogin>(`/cli/login/${encodeURIComponent(code)}`)).data!;
}

export async function answerLogin(api: ApiClient, userCode: string, answer: Grant | 'deny'): Promise<void> {
  await api.request('POST', '/cli/login/approve', { body: { userCode, ...(answer === 'deny' ? { deny: true } : grantBody(answer)) } });
}

/** Publishing's and uploads' view of the account (see account-hosting.ts); `openDomains` shows a site's domains. */
export function createAccountHosting(api: ApiClient, openDomains: AccountHosting['openDomains']): AccountHosting {
  return {
    openDomains,
    sites: () => listSites(api),
    createSite: (name: string) => createSite(api, name),
    async deployToken(site: string, access: DeployAccess) {
      return (await api.request<{ token: string; hostUrl: string }>('POST', `/sites/${encodeURIComponent(site)}/deploy-tokens`, { body: { access } })).data!;
    },
    async uploadToken() {
      return (await api.request<{ token: string; assetsUrl: string; expiresAt: string }>('POST', '/upload-tokens', { body: {} })).data!;
    },
  };
}
