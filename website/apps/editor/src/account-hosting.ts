/**
 * What publishing and uploads use of the signed-in account: its sites (and making one), and the short-lived deploy and upload tokens
 * pb-api issues for them. platform.tsx provides it once someone is signed in; publish-state.ts and asset-state.ts
 * only see this interface, so the account code stays out of the editor's first chunk. Tokens live in memory only.
 */

/** What a site name may be, as pb-api says it. */
export const SITE_NAME_RULE = 'A site name is 1 to 49 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.';

export type DeployAccess = 'read' | 'deploy' | 'production';

export interface AccountSite {
  name: string;
  role: 'owner' | 'editor';
}

export interface AccountHosting {
  /** The account's sites, which deploys go to. */
  sites(): Promise<AccountSite[]>;
  /** Creates a site the account owns. */
  createSite(name: string): Promise<AccountSite>;
  /** A deploy token for one site, and the host it is for. */
  deployToken(site: string, access: DeployAccess): Promise<{ token: string; hostUrl: string }>;
  /** An upload token, the asset server it is for, and when it expires (ISO 8601). */
  uploadToken(): Promise<{ token: string; assetsUrl: string; expiresAt: string }>;
  /** Opens the dialog for a site's custom domains; focus goes to `returnFocus`'s element as it closes. */
  openDomains(site: AccountSite, returnFocus?: () => HTMLElement | undefined): void;
}
