/**
 * Publishing from the editor: the last publish report, the project's site address, whether images
 * are bundled, the site.zip download, and deploying to a host (see `hosting.ts`). The dialog that
 * shows it is `PublishDialog.tsx`.
 */

import { createSignal, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import type { DeployInfo, Fetcher, PublishResult } from '@portfolio-blog/publisher';
import { hasBundlableAssets } from './assets.js';
import { sceneRuntimeOptions } from './scene-runtime.js';
import {
  deployDocument,
  forgetSiteName,
  promoteDeploy,
  readHostSettings,
  readSiteName,
  writeHostSettings,
  writeSiteName,
  type HostSettings,
} from './hosting.js';
import { slugify, type StorageLike } from './projects';

/** Where each project's site address (used for the sitemap and RSS feed) is remembered, by project id. */
const SITE_URL_KEY_PREFIX = 'portfolio-builder-site-url:';

/** Hands `blob` to the browser as a download. */
export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Revoking right after click() can cancel the download in some browsers; give it time to start.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * The publishing engine (pages, feeds, the zip), fetched the first time the site is published: the editor's first
 * chunk stays small, and publishing is already asynchronous.
 */
export const loadPublisher = () => import('@portfolio-blog/publisher');

// Skip the HTTP cache: the canvas loaded these same URLs as plain images, and a cached copy saved without
// CORS headers would make this cross-origin fetch fail.
const fetchUncached: Fetcher = (url) => fetch(url, { cache: 'no-store' });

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

  /** Counts publishes, so one that waited for the scene runtime does not overwrite a newer one's report. */
  let publishRun = 0;

  async function publish() {
    const run = ++publishRun;
    setDeployError(null);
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
      downloadBlob(new Blob([new Uint8Array(zip)], { type: 'application/zip' }), `${slugify(deps.project().name)}-site.zip`);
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
      const outcome = await promoteDeploy(host(), last.deploy.site, last.deploy.id);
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

  /** Forgets a deleted project's site address and site name. */
  function forgetProject(id: string) {
    try {
      storage.removeItem(SITE_URL_KEY_PREFIX + id);
    } catch {
      // Only a convenience; nothing to do.
    }
    forgetSiteName(storage, id);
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
    siteName,
    changeSiteName,
    deploying,
    deployStatus,
    deployError,
    lastDeploy,
    deploy,
    promote,
    openProject,
    forgetProject,
  };
}
