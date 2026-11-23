import type { RenderOptions, RenderWarningCode } from '@portfolio-blog/renderer';

export interface PublishOptions {
  /** `lang` attribute of every page. Defaults to `en`. */
  lang?: string;
  /**
   * Public address of the site, e.g. `https://example.com` (a path is allowed: `https://me.github.io/site`).
   * When set, `sitemap.xml` and `robots.txt` are generated. Only `http` and `https` are accepted.
   */
  siteUrl?: string;
  /** Breakpoint name -> minimum width in px, as for the renderer. */
  breakpoints?: RenderOptions['breakpoints'];
}

export interface PublishedFile {
  /** Path relative to the site root, with `/` separators. Always safe to join onto an output directory. */
  path: string;
  /** Text for pages and generated files; bytes for copied assets. */
  content: string | Uint8Array;
  contentType: string;
}

/** A local asset that a published page references and that belongs in the site. */
export interface PublishedAsset {
  /**
   * What to load: the URL from the document as a path relative to wherever its assets live, without query,
   * fragment, percent-escapes, or a leading `/` (e.g. `img/hero photo.png`). May contain `..`, so a loader
   * must decide for itself what it is willing to read.
   */
  source: string;
  /** Where the copy goes in the site, e.g. `assets/hero-photo.png`. Pages already point here. */
  path: string;
  contentType: string;
}

export interface PublishedPage {
  pageId: string;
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
  | 'no-home-page'
  | 'needs-runtime'
  | 'missing-asset';

export interface PublishIssue {
  code: PublishIssueCode;
  message: string;
  pageId?: string;
  nodeId?: string;
}

export interface PublishResult {
  /** True when every page published. An unpublishable page fails the whole site, so nothing is half-published. */
  ok: boolean;
  /** The site's files, sorted by path. Empty unless `ok`. */
  files: PublishedFile[];
  /**
   * Local assets the pages reference, which must be loaded into `files` (see `bundleAssets`) before the site is
   * complete. Empty unless `ok`.
   */
  assets: PublishedAsset[];
  /** Pages that map to a file, whether or not the site as a whole published. */
  pages: PublishedPage[];
  /** Problems that stop publishing. */
  errors: PublishIssue[];
  /** Things that were skipped or degraded but do not stop publishing. */
  warnings: PublishIssue[];
}
