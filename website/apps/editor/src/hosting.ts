/**
 * Deploying from the editor to a host (`pb-host`, in `apps/host`): the host's address and token, each project's
 * site name, and the deploy itself. The dialog is `PublishDialog.tsx`; its state is `publish-state.ts`.
 */

import type { SiteDocument } from '@portfolio-blog/document';
import {
  DEFAULT_HOST_URL,
  DeployError,
  deploySite,
  getSiteInfo,
  isSiteName,
  normalizeHostUrl,
  setProduction,
  toSiteName,
  type DeployFetcher,
  type DeployInfo,
  type Fetcher,
  type HostTarget,
} from '@portfolio-blog/publisher';
import type { AccountHosting, DeployAccess } from './account-hosting';
import { hasBundlableAssets } from './assets.js';
import { sceneRuntimeOptions } from './scene-runtime.js';
import type { StorageLike } from './projects';
import { SITE_NAME_KEY_PREFIX } from './publish-keys';

/** The host's address and deploy token, shared by every project (like the asset server's). */
const HOST_KEY = 'portfolio-builder-host';

export interface HostSettings {
  /** The host's deploy API, e.g. `http://localhost:8790`. */
  url: string;
  /** The deploy token, when the host was started with one. */
  token: string;
}

export function readHostSettings(storage: StorageLike): HostSettings {
  try {
    const saved: unknown = JSON.parse(storage.getItem(HOST_KEY) ?? 'null');
    if (saved && typeof saved === 'object') {
      const { url, token } = saved as Record<string, unknown>;
      return { url: typeof url === 'string' ? url : DEFAULT_HOST_URL, token: typeof token === 'string' ? token : '' };
    }
  } catch {
    // Unreadable settings mean the defaults.
  }
  return { url: DEFAULT_HOST_URL, token: '' };
}

export function writeHostSettings(storage: StorageLike, settings: HostSettings): void {
  try {
    storage.setItem(HOST_KEY, JSON.stringify(settings));
  } catch {
    // A full storage only means the settings are asked for again next time.
  }
}

/** The project's site name: the one chosen for it, or one made from the project's name. */
export function readSiteName(storage: StorageLike, projectId: string, projectName: string): string {
  try {
    const saved = storage.getItem(SITE_NAME_KEY_PREFIX + projectId);
    if (saved !== null && saved !== '') return saved;
  } catch {
    // Fall back to the project's name.
  }
  return toSiteName(projectName);
}

export function writeSiteName(storage: StorageLike, projectId: string, name: string): void {
  try {
    storage.setItem(SITE_NAME_KEY_PREFIX + projectId, name);
  } catch {
    // Only a convenience.
  }
}

/**
 * The host and deploy tokens for `site` from the signed-in account: the host pb-api names, and a source that keeps
 * one token in memory and asks for another only when the host says it expired.
 */
export async function accountTarget(account: AccountHosting, site: string, access: DeployAccess): Promise<HostTarget> {
  let current = await account.deployToken(site, access);
  return {
    url: current.hostUrl,
    token: async (expired) => {
      if (expired !== undefined && expired === current.token) current = await account.deployToken(site, access);
      return current.token;
    },
  };
}

export type DeployOutcome =
  | { ok: true; deploy: DeployInfo; productionUrl: string }
  | { ok: false; message: string };

export interface DeployRequest {
  settings: HostSettings;
  site: string;
  /** The site address from the publish dialog, or empty to use the site's address on the host. */
  siteUrl: string;
  /** Copy the images into the deploy, as for the download. */
  bundleImages: boolean;
  /** Make the deploy live, not only a preview. */
  production: boolean;
  fetcher?: DeployFetcher;
  /** The signed-in account: its deploy tokens and host replace `settings`. */
  account?: AccountHosting | null;
  /** How images are fetched from the asset server. */
  assetFetcher?: Fetcher;
  onStatus?(status: string): void;
}

const failure = (error: unknown): { ok: false; message: string } => ({
  ok: false,
  message: error instanceof DeployError ? error.message : `The deploy failed: ${error instanceof Error ? error.message : String(error)}`,
});

/**
 * Publishes `doc` for the host and deploys it. The host serves every site at the root of its own address, so the
 * pages are published for that address (or for the dialog's site address, which then must not have a path). Never
 * throws: every failure comes back as a message to show.
 */
export async function deployDocument(doc: SiteDocument, request: DeployRequest): Promise<DeployOutcome> {
  if (!isSiteName(request.site)) {
    return { ok: false, message: 'The site name can have lowercase letters, digits and single hyphens (up to 49), and must start and end with a letter or digit.' };
  }
  const url = normalizeHostUrl(request.settings.url);
  if (!request.account && url === null) return { ok: false, message: `Set the host's address first, e.g. ${DEFAULT_HOST_URL}.` };
  try {
    const target = request.account
      ? await accountTarget(request.account, request.site, request.production ? 'production' : 'deploy')
      : { url: url!, ...(request.settings.token !== '' ? { token: request.settings.token } : {}) };
    request.onStatus?.('Asking the host…');
    const info = await getSiteInfo(target, request.site, request.fetcher);
    const siteUrl = request.siteUrl.trim() === '' ? info.productionUrl : request.siteUrl.trim();
    let path = '/';
    try {
      path = new URL(siteUrl).pathname;
    } catch {
      // publishSite reports a bad address.
    }
    if (path !== '/' && path !== '') {
      return { ok: false, message: `The host serves sites at the root of their address, so the site address cannot have a path (${siteUrl}). Clear it to use ${info.productionUrl}.` };
    }
    const bundleAssets = request.bundleImages && hasBundlableAssets(doc);
    // The publishing engine is a chunk of its own (see publish-state.ts); a failed load is reported like any failure.
    const { fetchAsset, loadAssets, publishSite } = await import('@portfolio-blog/publisher');
    const result = publishSite(doc, { siteUrl, ...(bundleAssets ? { bundleAssets } : {}), ...(await sceneRuntimeOptions(doc)) });
    if (!result.ok) return { ok: false, message: `The site cannot be published: ${result.errors.map((error) => error.message).join(' ')}` };
    if (result.assets.length > 0) request.onStatus?.('Fetching images…');
    const images = await loadAssets(result.assets, (asset) => fetchAsset(asset, request.assetFetcher));
    if (images.failures.length > 0) {
      const first = images.failures[0]!;
      return {
        ok: false,
        message: `${images.failures.length} image file(s) could not be fetched from the asset server, so nothing was deployed (first: ${first.asset.file}: ${first.reason}).`,
      };
    }
    request.onStatus?.('Uploading…');
    const deploy = await deploySite(target, [...result.files, ...images.files], {
      site: request.site,
      production: request.production,
      ...(request.fetcher !== undefined ? { fetcher: request.fetcher } : {}),
      onProgress: (done, total) => request.onStatus?.(`Uploading ${done} of ${total} files…`),
    });
    return { ok: true, deploy, productionUrl: info.productionUrl };
  } catch (error) {
    return failure(error);
  }
}

/** Makes a deploy live. Never throws. */
export async function promoteDeploy(
  settings: HostSettings,
  site: string,
  deployId: string,
  fetcher?: DeployFetcher,
  account?: AccountHosting | null,
): Promise<{ ok: true; productionUrl: string } | { ok: false; message: string }> {
  const url = normalizeHostUrl(settings.url);
  if (!account && url === null) return { ok: false, message: `Set the host's address first, e.g. ${DEFAULT_HOST_URL}.` };
  try {
    const target = account ? await accountTarget(account, site, 'production') : { url: url!, ...(settings.token !== '' ? { token: settings.token } : {}) };
    const info = await setProduction(target, site, deployId, fetcher);
    return { ok: true, productionUrl: info.productionUrl };
  } catch (error) {
    return failure(error);
  }
}
