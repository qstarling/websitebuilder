/**
 * Publishing from the editor: the last publish report, the project's site address, whether images
 * are bundled, and the site.zip download. The dialog that shows it is `PublishDialog.tsx`.
 */

import { createSignal, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { createZip, fetchAsset, loadAssets, publishSite, type PublishResult } from '@portfolio-blog/publisher';
import { hasBundlableImages } from './assets.js';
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

  function publish() {
    const doc = deps.document();
    const address = siteUrl().trim();
    const bundleAssets = bundleImages() && hasBundlableImages(doc);
    const result = publishSite(doc, { ...(address === '' ? {} : { siteUrl: address }), ...(bundleAssets ? { bundleAssets } : {}) });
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
    publish();
  }

  function changeBundleImages(value: boolean) {
    setBundleImages(value);
    publish();
  }

  /** Downloads the site as a zip, with copies of its images fetched from the asset server when they are bundled. */
  async function downloadSite() {
    const result = report();
    if (!result?.ok || downloading()) return;
    setDownloadError(null);
    setDownloading(true);
    try {
      // Skip the HTTP cache: the canvas loaded these same URLs as plain images, and a cached copy saved without
      // CORS headers would make this cross-origin fetch fail.
      const images = await loadAssets(result.assets, (asset) => fetchAsset(asset, (url) => fetch(url, { cache: 'no-store' })));
      if (images.failures.length > 0) {
        const first = images.failures[0]!;
        setDownloadError(
          `${images.failures.length} image file(s) could not be fetched from the asset server, so nothing was downloaded ` +
          `(first: ${first.asset.file}: ${first.reason}). Check that the asset server is running, or turn off "Include images".`,
        );
        return;
      }
      const zip = createZip([...result.files, ...images.files], { folder: 'site' });
      downloadBlob(new Blob([new Uint8Array(zip)], { type: 'application/zip' }), `${slugify(deps.project().name)}-site.zip`);
    } finally {
      setDownloading(false);
    }
  }

  /** Called when another project opens: its own site address, and no report from the last one. */
  function openProject(id: string) {
    setReport(null);
    setSiteUrl(readSiteUrl(id));
  }

  /** Forgets a deleted project's site address. */
  function forgetProject(id: string) {
    try {
      storage.removeItem(SITE_URL_KEY_PREFIX + id);
    } catch {
      // Only a convenience; nothing to do.
    }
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
    openProject,
    forgetProject,
  };
}
