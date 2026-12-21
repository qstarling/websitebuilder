import type { ContentKind, RenderOptions, RenderWarningCode } from '@portfolio-blog/renderer';

export interface PublishOptions {
  /** `lang` attribute of every page. Defaults to `en`. */
  lang?: string;
  /**
   * Public address of the site, e.g. `https://example.com` (a path is allowed: `https://me.github.io/site`).
   * When set, `sitemap.xml` is generated, `robots.txt` too when the site is at the domain root, and an RSS
   * feed of the newest posts (`feed.xml`) when the posts have a listing page.
   * Only `http` and `https` are accepted. A path in it is also the base path, unless `basePath` is given.
   */
  siteUrl?: string;
  /**
   * Path the site is served under, e.g. `/blog` for `https://example.com/blog/`. Every root-relative link
   * and asset URL in the pages gets it in front (`/about` becomes `/blog/about`); the files themselves are
   * still written at the root of the output. Defaults to the path of `siteUrl`, or the domain root.
   * If both are given and `siteUrl` has a path, the two must match.
   */
  basePath?: string;
  /** Breakpoint name -> minimum width in px, as for the renderer. */
  breakpoints?: RenderOptions['breakpoints'];
  /**
   * Copy the asset pipeline's image files into the site instead of linking to the pipeline. Pages then link
   * every variant at `/assets/<file>` (after the base path), and `assets` in the result lists the files to copy
   * there. The publisher only builds strings, so the caller fetches the bytes: the CLI reads them from the
   * pipeline's store or downloads them, and the editor downloads them into the zip.
   */
  bundleAssets?: boolean;
  /**
   * The time to publish as of (a `Date`, ms since 1970, or an ISO timestamp). Defaults to the current time.
   * Posts and projects dated after it are scheduled: they are left out, with a `scheduled` warning, until a
   * publish at or after their date. Pass a fixed time for output that does not depend on the clock.
   */
  now?: Date | number | string;
  /**
   * The scene runtime's files (`sceneRuntimeFiles()` from `@portfolio-blog/scene-runtime/files`): a boot script, the
   * viewer and the Wasm module, named by their content. Required when a published page has a 3D scene, which
   * otherwise fails with `missing-scene-runtime`; written only then. The package is large, so callers import it
   * only when `needsSceneRuntime(doc)` says so.
   */
  sceneRuntime?: readonly PublishedFile[];
  /**
   * The puzzle runtime's files (`puzzleRuntimeFiles()` from `@portfolio-blog/puzzle-runtime/files`): a boot script,
   * the board and unlocking code, and each game's rules, named by their content. Required when a published page has a
   * locked block, which otherwise fails with `missing-puzzle-runtime`; written only then. Callers import it only when
   * `needsPuzzleRuntime(doc)` says so.
   */
  puzzleRuntime?: readonly PublishedFile[];
}

/** An asset pipeline file the site needs at `path`, when publishing with `bundleAssets`. */
export interface PublishedAsset {
  /** Where it goes in the site, e.g. `assets/hero-640w.3f9a1c2b7d4e.avif`. */
  path: string;
  /** Its name in the pipeline's store (`<root>/files/<file>`). Its 12 hex digits are the start of its SHA-256. */
  file: string;
  /** Where the asset pipeline serves it. */
  url: string;
  /** Its full SHA-256, when the document has it. Without it, only the 12 hex digits in `file` are checked. */
  sha256?: string;
  mimeType: string;
  /** The asset it belongs to. */
  assetId: string;
}

export interface PublishedFile {
  /** Path relative to the site root, with `/` separators. Always safe to join onto an output directory. */
  path: string;
  /** Text for pages and scripts; bytes for the scene runtime's Wasm. */
  content: string | Uint8Array;
  contentType: string;
}

/** A file to write or zip: a published page (text) or a bundled asset (bytes). */
export interface SiteFile {
  path: string;
  content: string | Uint8Array;
}

/**
 * What produced a published file: a page of the document, a post or project, a collection's listing,
 * one tag's page, or a collection's tag index.
 */
export type PublishedKind = 'page' | 'post' | 'project' | 'listing' | 'tag' | 'tag-index';

export interface PublishedPage {
  kind: PublishedKind;
  /** The page's id, for `kind: 'page'`. */
  pageId?: string;
  /** The post's or project's id, for `kind: 'post'` and `'project'`. */
  contentId?: string;
  /** The collection a post, project, listing or tag page belongs to. */
  collection?: ContentKind;
  /** The tag's slug, for `kind: 'tag'`, e.g. `typescript`. */
  tag?: string;
  /** When the content last changed (an ISO timestamp), for posts, projects, listings and tag pages; used as the sitemap's `lastmod`. */
  lastModified?: string;
  /** The route as normalised for the site, e.g. `/about`. */
  route: string;
  /** The file that serves the route, e.g. `about/index.html`. */
  path: string;
}

export type PublishIssueCode =
  | RenderWarningCode
  | 'no-pages'
  | 'invalid-route'
  | 'duplicate-route'
  | 'path-conflict'
  | 'invalid-site-url'
  | 'invalid-base-path'
  | 'base-path-mismatch'
  | 'no-robots-txt'
  | 'no-home-page'
  | 'missing-scene-runtime'
  | 'missing-puzzle-runtime'
  | 'model-not-bundled'
  | 'needs-wasm-csp'
  | 'local-asset'
  | 'share-image-not-public'
  | 'invalid-now'
  | 'scheduled';

export interface PublishIssue {
  code: PublishIssueCode;
  message: string;
  pageId?: string;
  /** The post or project the issue is about. */
  contentId?: string;
  /** The asset the issue is about. */
  assetId?: string;
  collection?: ContentKind;
  nodeId?: string;
}

export interface PublishResult {
  /** True when every page published. An unpublishable page fails the whole site, so nothing is half-published. */
  ok: boolean;
  /** The site's files, sorted by path. Empty unless `ok`. */
  files: PublishedFile[];
  /**
   * Pages, published posts and projects, and listing pages that map to a file, whether or not the site as
   * a whole published. Drafts (items without `publishedAt`) and scheduled items (dated after `now`) are not included.
   */
  pages: PublishedPage[];
  /** With `bundleAssets`, the asset files (image variants and models) the pages link to, sorted by path; otherwise empty. */
  assets: PublishedAsset[];
  /** Problems that stop publishing. */
  errors: PublishIssue[];
  /** Things that were skipped or degraded but do not stop publishing. */
  warnings: PublishIssue[];
}
