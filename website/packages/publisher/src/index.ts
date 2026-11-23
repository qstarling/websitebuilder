/**
 * @packageDocumentation
 * Static publishing: a `SiteDocument` in, the files of a website out.
 *
 * - `publishSite` builds the files (pure; runs in the browser and in Node).
 * - `bundleAssets` copies the local images and models the pages use into the site, via a host-supplied loader
 *   (`fetchAssetLoader` for browsers; the CLI reads the file system).
 * - `createZip` packs them for download.
 * - `routeToPath` is the one place that decides which file a page route becomes.
 *
 * Writing the files to disk is the CLI's job (`@portfolio-blog/cli`); this package never touches a file system.
 */

export { publishSite } from './publish.js';
export { createZip } from './zip.js';
export { ASSETS_DIR, assetKey, bundleAssets, contentTypeOf, fetchAssetLoader, isLocalAssetUrl } from './assets.js';
export type { AssetLoader, FetchLike } from './assets.js';
export type { ZipOptions } from './zip.js';
export { routeToPath, findPathConflicts } from './routes.js';
export type { RouteResult } from './routes.js';
export type {
  PublishIssue,
  PublishIssueCode,
  PublishOptions,
  PublishedAsset,
  PublishResult,
  PublishedFile,
  PublishedPage,
} from './types.js';
