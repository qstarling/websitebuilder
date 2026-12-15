/**
 * Publishing from the editor: the last publish report, the project's site address, whether images
 * are bundled, the site.zip download, and deploying to a host (see `hosting.ts`). The dialog that
 * shows it is `PublishDialog.tsx`.
 */

import { createSignal, type Accessor } from 'solid-js';
import { getContentItem, slugify, type SiteDocument } from '@portfolio-blog/document';
import { isSiteName, type DeployInfo, type Fetcher, type PublishIssue, type PublishResult } from '@portfolio-blog/publisher';
import { hasBundlableAssets } from './assets.js';
import { sceneRuntimeOptions } from './scene-runtime.js';
import {
  deployDocument,
  promoteDeploy,
  readHostSettings,
  readSiteName,
  writeHostSettings,
  writeSiteName,
  type HostSettings,
} from './hosting.js';
import { downloadBlob } from './import-export';
import type { StorageLike } from './projects';
import { SITE_URL_KEY_PREFIX } from './publish-keys';
import { SITE_NAME_RULE, type AccountHosting, type AccountSite } from './account-hosting';

/**
 * The publishing engine (pages, feeds, the zip), fetched the first time the site is published: the editor's first
 * chunk stays small, and publishing is already asynchronous.
 */
export const loadPublisher = () => import('@portfolio-blog/publisher');

// Skip the HTTP cache: the canvas loaded these same URLs as plain images, and a cached copy saved without
// CORS headers would make this cross-origin fetch fail.
const fetchUncached: Fetcher = (url) => fetch(url, { cache: 'no-store' });

/**
 * Where an image without alt text is: its page, post or project (a key for it, its title and its route), or the site's
 * header or footer.
 */
function placeOf(doc: SiteDocument, issue: PublishIssue): { key: string; title: string; route?: string } {
  if (issue.collection !== undefined && issue.contentId !== undefined) {
    const item = getContentItem(doc, issue.collection, issue.contentId);
    return { key: `${issue.collection}:${issue.contentId}`, title: item?.title || issue.contentId, route: item?.route };
  }
  if (issue.pageId !== undefined) {
    const page = doc.pages[issue.pageId];
    return { key: `page:${issue.pageId}`, title: page?.title || issue.pageId, route: page?.route };
  }
  return { key: 'site', title: 'The site header or footer' };
}

/**
 * A report's warnings split into the images without alt text (shown together, with the places they are in, each
 * once, by title, and with its route when another place has the same title) and the rest.
 */
export function groupAltWarnings(doc: SiteDocument, warnings: PublishIssue[]): { missingAlt: number; places: string[]; others: PublishIssue[] } {
  const missing = warnings.filter((issue) => issue.code === 'missing-alt');
  const places = new Map(missing.map((issue) => placeOf(doc, issue)).map((place) => [place.key, place]));
  const titles = [...places.values()].map((place) => place.title);
  const shared = (title: string) => titles.indexOf(title) !== titles.lastIndexOf(title);
  return {
    missingAlt: missing.length,
    places: [...places.values()].map((place) => (place.route !== undefined && shared(place.title) ? `${place.title} (${place.route})` : place.title)),
    others: warnings.filter((issue) => issue.code !== 'missing-alt'),
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The last deploy of the open project, and the site's own address. */
export interface LastDeploy {
  deploy: DeployInfo;
  productionUrl: string;
}

export interface PublishDeps {
  storage: StorageLike;
  document: Accessor<SiteDocument>;
  /** The open project's id and name: the site address is kept per project, and the zip is named after it. */
  project: Accessor<{ id: string; name: string }>;
  setStatus(status: string): void;
  /** The signed-in account: deploys go to its sites, with its deploy tokens, and no token is asked for or kept. */
  account?: Accessor<AccountHosting | null>;
  /** The top bar's Publish button: where focus goes when a dialog that replaced the report closes. */
  publishButton?: () => HTMLElement | undefined;
}

export type PublishState = ReturnType<typeof createPublishState>;

export function createPublishState(deps: PublishDeps) {
  const { storage } = deps;
  /** The public address the open project is published at; empty when not set. */
  const readSiteUrl = (id: string): string => {
    try {
      return storage.getItem(SITE_URL_KEY_PREFIX + id) ?? '';
    } catch {
      return '';
    }
  };
  const [report, setReport] = createSignal<PublishResult | null>(null);
  const [siteUrl, setSiteUrl] = createSignal(readSiteUrl(deps.project().id));
  /** Whether a published site carries its own copies of the images (on by default). */
  const [bundleImages, setBundleImages] = createSignal(true);
  const [downloading, setDownloading] = createSignal(false);
  const [downloadError, setDownloadError] = createSignal<string | null>(null);
  const [host, setHost] = createSignal(readHostSettings(storage));
  const [siteName, setSiteName] = createSignal(readSiteName(storage, deps.project().id, deps.project().name));
  /** What is being deployed right now, if anything. */
  const [deploying, setDeploying] = createSignal<'preview' | 'production' | 'promote' | null>(null);
  const [deployStatus, setDeployStatus] = createSignal<string | null>(null);
  const [deployError, setDeployError] = createSignal<string | null>(null);
  const [lastDeploy, setLastDeploy] = createSignal<LastDeploy | null>(null);
  const account = () => deps.account?.() ?? null;
  /** The signed-in account's sites, read each time the dialog opens; null when signed out or not read yet. */
  const [sites, setSites] = createSignal<AccountSite[] | null>(null);
  const [creatingSite, setCreatingSite] = createSignal(false);
  /** Why the last site could not be created. */
  const [siteError, setSiteError] = createSignal<string | null>(null);

  /** Counts reads of the sites, so an older one's answer or failure never replaces a newer one's. */
  let sitesRead = 0;

  /** Reads the account's sites, and picks one when the project's site name is none of them. A failed read keeps the sites known. */
  async function loadSites(from: AccountHosting) {
    const read = ++sitesRead;
    const current = () => read === sitesRead && account() === from;
    try {
      const list = await from.sites();
      if (!current()) return;
      setSites(list);
      if (list.length > 0 && !list.some((site) => site.name === siteName())) setSiteName(list[0]!.name);
    } catch (error) {
      if (!current()) return;
      setSites((known) => known ?? []);
      setDeployError(`Your account's sites could not be read: ${messageOf(error)}`);
    }
  }

  /**
   * Creates a site in the account and deploys go to it from then on; true once it is made. An answer that comes after
   * another project opened, or the account changed, is not this project's and is dropped.
   */
  async function createSite(name: string): Promise<boolean> {
    const from = account();
    if (!from || creatingSite()) return false;
    if (!isSiteName(name)) {
      setSiteError(SITE_NAME_RULE);
      return false;
    }
    const projectId = deps.project().id;
    const current = () => deps.project().id === projectId && account() === from;
    setSiteError(null);
    setCreatingSite(true);
    try {
      const site = await from.createSite(name);
      if (!current()) return false;
      setSites((known) => [...(known ?? []).filter((other) => other.name !== site.name), site]);
      changeSiteName(site.name);
      await loadSites(from);
      return true;
    } catch (error) {
      if (current()) setSiteError(messageOf(error));
      return false;
    } finally {
      setCreatingSite(false);
    }
  }

  /** The selected site when the account owns it: only owners change a site's domains. */
  const ownedSite = () => sites()?.find((site) => site.name === siteName() && site.role === 'owner') ?? null;

  /** Opens the selected site's domains, closing the report first so two dialogs are never open at once. */
  function openDomains() {
    const site = ownedSite();
    const from = account();
    if (!site || !from) return;
    setReport(null);
    from.openDomains(site, deps.publishButton);
  }

  /** Counts publishes, so one that waited for the scene runtime does not overwrite a newer one's report. */
  let publishRun = 0;

  async function publish() {
    const run = ++publishRun;
    setDeployError(null);
    setSiteError(null);
    const signedIn = account();
    if (signedIn) void loadSites(signedIn);
    else setSites(null);
    const doc = deps.document();
    const address = siteUrl().trim();
    const bundleAssets = bundleImages() && hasBundlableAssets(doc);
    let loaded: [Awaited<ReturnType<typeof loadPublisher>>, Awaited<ReturnType<typeof sceneRuntimeOptions>>];
    try {
      loaded = await Promise.all([loadPublisher(), sceneRuntimeOptions(doc)]);
    } catch {
      if (run === publishRun) deps.setStatus('Publish failed: the publishing tools could not be loaded. Check your connection and try again.');
      return;
    }
    if (run !== publishRun) return;
    const [{ publishSite }, runtime] = loaded;
    const result = publishSite(doc, {
      ...(address === '' ? {} : { siteUrl: address }),
      ...(bundleAssets ? { bundleAssets } : {}),
      ...runtime,
    });
    setDownloadError(null);
    setReport(result);
    deps.setStatus(result.ok ? `Published ${result.pages.length} page(s)` : 'Publish failed');
  }

  /** Remembers the site address for this project and publishes again with it. */
  function changeSiteUrl(value: string) {
    setSiteUrl(value.trim());
    try {
      if (value.trim() === '') storage.removeItem(SITE_URL_KEY_PREFIX + deps.project().id);
      else storage.setItem(SITE_URL_KEY_PREFIX + deps.project().id, value.trim());
    } catch {
      // A full storage only means the address is asked for again next time.
    }
    void publish();
  }

  function changeBundleImages(value: boolean) {
    setBundleImages(value);
    void publish();
  }

  /** Downloads the site as a zip, with copies of its images fetched from the asset server when they are bundled. */
  async function downloadSite() {
    const result = report();
    if (!result?.ok || downloading()) return;
    setDownloadError(null);
    setDownloading(true);
    try {
      // Loaded already: a report comes from publishing.
      const { createZip, fetchAsset, loadAssets } = await loadPublisher();
      const images = await loadAssets(result.assets, (asset) => fetchAsset(asset, fetchUncached));
      if (images.failures.length > 0) {
        const first = images.failures[0]!;
        setDownloadError(
          `${images.failures.length} image file(s) could not be fetched from the asset server, so nothing was downloaded ` +
          `(first: ${first.asset.file}: ${first.reason}). Check that the asset server is running, or turn off "Include images and models".`,
        );
        return;
      }
      const zip = createZip([...result.files, ...images.files], { folder: 'site' });
      downloadBlob(new Blob([new Uint8Array(zip)], { type: 'application/zip' }), `${slugify(deps.project().name, 'project')}-site.zip`);
    } finally {
      setDownloading(false);
    }
  }

  function changeHost(patch: Partial<HostSettings>) {
    const next = { ...host(), ...patch };
    setHost(next);
    writeHostSettings(storage, next);
  }

  function changeSiteName(value: string) {
    const name = value.trim().toLowerCase();
    setSiteName(name);
    writeSiteName(storage, deps.project().id, name);
    setLastDeploy(null);
  }

  /** Deploys the site to the host, as a preview or live. */
  async function deploy(production: boolean) {
    if (!report()?.ok || deploying() !== null) return;
    setDeployError(null);
    setDeploying(production ? 'production' : 'preview');
    try {
      const outcome = await deployDocument(deps.document(), {
        settings: host(),
        site: siteName(),
        siteUrl: siteUrl(),
        bundleImages: bundleImages(),
        production,
        account: account(),
        assetFetcher: fetchUncached,
        onStatus: setDeployStatus,
      });
      if (!outcome.ok) {
        setDeployError(outcome.message);
        deps.setStatus('Deploy failed');
        return;
      }
      setLastDeploy({ deploy: outcome.deploy, productionUrl: outcome.productionUrl });
      deps.setStatus(outcome.deploy.production ? `Deployed live to ${outcome.productionUrl}` : 'Deployed a preview');
    } finally {
      setDeploying(null);
      setDeployStatus(null);
    }
  }

  /** Makes the last preview live. */
  async function promote() {
    const last = lastDeploy();
    if (!last || last.deploy.production || deploying() !== null) return;
    setDeployError(null);
    setDeploying('promote');
    try {
      const outcome = await promoteDeploy(host(), last.deploy.site, last.deploy.id, undefined, account());
      if (!outcome.ok) {
        setDeployError(outcome.message);
        return;
      }
      setLastDeploy({ deploy: { ...last.deploy, production: true }, productionUrl: outcome.productionUrl });
      deps.setStatus(`The preview is live at ${outcome.productionUrl}`);
    } finally {
      setDeploying(null);
    }
  }

  /** Called when another project opens: its own site address and site name, and no report or deploy from the last one. */
  function openProject(id: string) {
    setReport(null);
    setSiteUrl(readSiteUrl(id));
    setSiteName(readSiteName(storage, id, deps.project().name));
    setLastDeploy(null);
    setDeployError(null);
  }

  return {
    report,
    close: () => setReport(null),
    siteUrl,
    bundleImages,
    downloading,
    downloadError,
    publish,
    changeSiteUrl,
    changeBundleImages,
    downloadSite,
    host,
    changeHost,
    /** Whether deploys go through the signed-in account, to its sites. */
    viaAccount: () => account() !== null,
    /** The account's sites; null until they are read. */
    sites,
    createSite,
    creatingSite,
    siteError,
    ownsSite: () => ownedSite() !== null,
    openDomains,
    siteName,
    changeSiteName,
    deploying,
    deployStatus,
    deployError,
    lastDeploy,
    deploy,
    promote,
    openProject,
  };
}
