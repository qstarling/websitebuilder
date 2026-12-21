export type RenderWarningCode =
  | 'missing-page'
  | 'invalid-node'
  | 'unknown-node-type'
  | 'invalid-style'
  | 'invalid-token'
  | 'invalid-url'
  | 'invalid-layout'
  | 'invalid-flow'
  | 'invalid-shape'
  | 'unknown-breakpoint'
  | 'duplicate-breakpoint'
  | 'ignored-children'
  | 'cycle'
  | 'depth-limit'
  | 'node-budget'
  | 'missing-component'
  | 'nested-link'
  | 'missing-timeline'
  | 'invalid-animation'
  | 'missing-scene'
  | 'missing-asset'
  | 'missing-alt'
  | 'invalid-lock';

/** Something in the document that was skipped or degraded instead of rendered as written. */
export interface RenderWarning {
  code: RenderWarningCode;
  message: string;
  nodeId?: string;
  /**
   * Set when the warning is about the site's shared header, footer or navigation (`SiteDocument.site`), which every
   * page shows alike, so a site publisher reports it once rather than for each page.
   */
  site?: true;
  /** Set when the warning is about the Markdown body of the post or project rendered, so an editor can show it there. */
  body?: true;
}

export interface RenderOptions {
  /**
   * Breakpoint name -> minimum viewport (or container) width in px. Mobile-first:
   * a rect at `md` applies from that width upwards. Defaults to {@link DEFAULT_BREAKPOINTS}.
   */
  breakpoints?: Readonly<Record<string, number>>;
  /**
   * What the breakpoints measure.
   * - `media` (default): the viewport. Use for published sites.
   * - `container`: the element matching `rootSelector`, which the host must provide. Use for
   *   previews drawn inside another page, where the viewport is not the page width. (The editor
   *   shows its previews in iframes, which are their own viewport, so it uses `media`.)
   */
  responsive?: 'media' | 'container';
  /**
   * Selector that receives the design-token variables and base typography. Defaults to `:root`.
   * In `container` mode it also becomes the query container, so it must be an element that wraps the
   * rendered page. Must be a simple selector (no commas, braces or comments).
   */
  rootSelector?: string;
  /**
   * Path the site is served under, e.g. `/blog` for a site at `https://example.com/blog/`. It is put in
   * front of every root-relative URL (`/about` becomes `/blog/about`); other URLs are left alone.
   * `''` or `/` (the default) means the domain root. Throws a `TypeError` if it is not a plain path.
   */
  basePath?: string;
  /**
   * Where the asset pipeline's files are served from on the site, as a root-relative folder such as `/assets`
   * (the base path goes in front). Set it when the files are copied into the site, as the publisher does with
   * `bundleAssets`: an image's variants are then linked as `<assetPath>/<file>`. Left out, they are linked at
   * the URLs the asset pipeline gave them. Throws a `TypeError` if it is not a plain path.
   */
  assetPath?: string;
  /**
   * The time to publish as of, in ms since 1970 or as an ISO timestamp. Posts and projects dated after it are
   * scheduled: they are left out of listings, tag pages and the tag index, as drafts are. Left out, every dated
   * item counts as published, as in the editor's previews. The publisher passes the time it publishes at.
   * Throws a `TypeError` if it is not a valid time.
   */
  now?: number | string;
  /**
   * Where the host serves the scene-interaction Wasm (`assets/scene-interaction.<h>.wasm` from
   * `@portfolio-blog/scene-runtime/files`), used as given: put any base path in front. 3D scenes write it into their
   * data for the viewer. Left out, as in the editor's previews, they render with an empty one.
   */
  sceneWasm?: string;
  /**
   * The site header and footer (`SiteDocument.site`) around the page:
   * - `on` (default): as published, with a skip link to `<main>` before the header;
   * - `inert`: each region gets the `inert` attribute and `data-pb-chrome`, so clicks and focus pass it by, and there
   *   is no skip link (the editor's canvas and previews);
   * - `off`: none.
   */
  chrome?: 'on' | 'inert' | 'off';
}

export interface RenderResult {
  /**
   * The page's `<main>`, with the site header before it and the footer after it when the document has them. Safe to
   * assign to `innerHTML`.
   */
  html: string;
  /** Everything the fragment needs: token variables, base rules, per-node and per-breakpoint rules. */
  css: string;
  /** Problems found in the document. Rendering never throws for bad document data. */
  warnings: RenderWarning[];
  /**
   * Set when the page has plays that need `MOTION_SCRIPT` (see `HtmlDocumentOptions.motionScript`): `in-view` and
   * `click` plays, and scroll plays that fall back to playing in view. Without the script they show without
   * animating.
   */
  motionScript?: true;
  /**
   * Set when the page has a 3D scene the viewer can enhance. It only does so when the page loads the scene runtime's
   * boot script (see `HtmlDocumentOptions.sceneBootScript`); without it the scene shows its poster and hotspot list.
   */
  scenes?: true;
  /**
   * Set when the page has a locked block. Its board only appears when the page loads the puzzle runtime's boot script
   * (see `HtmlDocumentOptions.lockBootScript`); without it the block shows its public text.
   */
  locks?: true;
}
