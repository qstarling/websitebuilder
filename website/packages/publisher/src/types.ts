import type { RenderOptions, RenderWarningCode } from '@portfolio-blog/renderer';

export interface PublishOptions {
  /** `lang` attribute of every page. Defaults to `en`. */
  lang?: string;
  /**
   * Public address of the site, e.g. `https://example.com` (a path is allowed: `https://me.github.io/site`).
   * When set, `sitemap.xml` is generated, and `robots.txt` too when the site is at the domain root.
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
}

export interface PublishedFile {
  /** Path relative to the site root, with `/` separators. Always safe to join onto an output directory. */
  path: string;
  content: string;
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
  | 'invalid-base-path'
  | 'base-path-mismatch'
  | 'no-robots-txt'
  | 'no-home-page'
  | 'needs-runtime';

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
  /** Pages that map to a file, whether or not the site as a whole published. */
  pages: PublishedPage[];
  /** Problems that stop publishing. */
  errors: PublishIssue[];
  /** Things that were skipped or degraded but do not stop publishing. */
  warnings: PublishIssue[];
}
