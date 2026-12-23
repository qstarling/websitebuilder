/**
 * @packageDocumentation
 * Static publishing: a `SiteDocument` in, the files of a website out.
 *
 * - `publishSite` builds the files (pure; runs in the browser and in Node).
 * - `createZip` packs them for download.
 * - `loadAssets` gathers the asset pipeline's image files for a site published with `bundleAssets`.
 * - `routeToPath` is the one place that decides which file a page route becomes.
 * - `deploySite` sends the files to a host (`pb-host`) as a preview or for production.
 *
 * Writing the files to disk is the CLI's job (`@portfolio-blog/cli`); this package never touches a file system.
 */

export { ASSETS_DIR, MOTION_SCRIPT_PATH, publishSite } from './publish.js';
export { assetMatches, fetchAsset, loadAssets } from './assets.js';
export { needsSceneRuntime } from './scenes.js';
export { needsPuzzleRuntime } from './locks.js';
export type { AssetFailure, Fetcher, LoadedAssets } from './assets.js';
export { createZip } from './zip.js';
export type { ZipOptions } from './zip.js';
export { routeToPath, findPathConflicts } from './routes.js';
export type { PathConflict } from './routes.js';
export type { RouteResult } from './routes.js';
export type {
  PublishIssue,
  PublishIssueCode,
  PublishOptions,
  PublishResult,
  PublishedAsset,
  PublishedFile,
  SiteFile,
  PublishedKind,
  PublishedPage,
} from './types.js';
export { rssFeed, FEED_PATH, FEED_LIMIT } from './feed.js';
export {
  DEFAULT_HOST_URL,
  DEPLOY_HEADER,
  DeployError,
  deploySite,
  getSiteInfo,
  isSiteName,
  listDeploys,
  normalizeHostUrl,
  renewingToken,
  setProduction,
  toSiteName,
} from './deploy.js';
export type { DeployFetcher, DeployInfo, DeployOptions, HostTarget, SiteInfo, TokenSource } from './deploy.js';
