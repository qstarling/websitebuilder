export type RenderWarningCode =
  | 'missing-page'
  | 'invalid-node'
  | 'unknown-node-type'
  | 'invalid-style'
  | 'invalid-token'
  | 'invalid-url'
  | 'invalid-layout'
  | 'invalid-shape'
  | 'unknown-breakpoint'
  | 'duplicate-breakpoint'
  | 'ignored-children'
  | 'cycle'
  | 'depth-limit';

/** Something in the document that was skipped or degraded instead of rendered as written. */
export interface RenderWarning {
  code: RenderWarningCode;
  message: string;
  nodeId?: string;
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
   *   previews inside another page (e.g. the editor canvas), where the viewport is not the page width.
   */
  responsive?: 'media' | 'container';
  /**
   * Selector that receives the design-token variables and base typography. Defaults to `:root`.
   * In `container` mode it also becomes the query container, so it must be an element that wraps the
   * rendered page. Must be a simple selector (no commas, braces or comments).
   */
  rootSelector?: string;
  /**
   * Called with every asset URL that reaches the page (image sources, 3D model URLs) after it has passed the
   * URL safety check; whatever it returns is used instead. The publisher uses it to point pages at the copies
   * of assets it puts in the site. The return value is escaped like any other attribute.
   */
  assetUrl?: (url: string, use: AssetUse) => string;
}

/** What an asset URL is used for. */
export type AssetUse = 'image' | 'model';

export interface RenderResult {
  /** The page as an HTML fragment (a single `<main>` element). Safe to assign to `innerHTML`. */
  html: string;
  /** Everything the fragment needs: token variables, base rules, per-node and per-breakpoint rules. */
  css: string;
  /** Problems found in the document. Rendering never throws for bad document data. */
  warnings: RenderWarning[];
}
