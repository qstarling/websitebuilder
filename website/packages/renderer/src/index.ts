/**
 * @packageDocumentation
 * Renders a `SiteDocument` page to HTML and CSS. One renderer for every surface:
 * the editor canvas, previews, and the static publisher all call `renderPage`.
 *
 * - Design tokens become CSS custom properties (`--color-primary`, `--space-md`, ...).
 * - Per-breakpoint layout rects become mobile-first `@media` (or `@container`) rules.
 * - Node `style` entries may name tokens (`color: "primary"`, `borderRadius: "md"`, `boxShadow: "sm"`) or give literals.
 * - Every element carries `data-node-id`, so hosts can map clicks back to nodes.
 * - Timelines become `@keyframes` and node animations `animation` rules, all off under reduced motion; the
 *   canvas renders with `renderPageStill`, which leaves them out.
 *
 * - Posts and projects (`doc.content`) render as article pages and listing pages, their bodies from Markdown,
 *   plus a page per tag and a tag index for each collection that has a listing.
 *
 * No DOM or Node APIs are used, and everything taken from the document is escaped.
 */

export { MAX_RENDERED_NODES, pagesOverNodeBudget, renderPageStill, renderedNodeCount } from './render.js';
export { animationWarnings, renderHtmlDocument, renderPage } from './page.js';
export {
  collectTags,
  formatDate,
  publishedItems,
  renderContentItem,
  renderContentListing,
  renderTagIndex,
  renderTagPage,
  tagIndexRoute,
  tagRoute,
  tagSlug,
} from './content.js';
export { renderContentItemDocument, renderContentListingDocument, renderTagIndexDocument, renderTagPageDocument } from './content-document.js';
export type { ContentKind, ContentTag } from './content.js';
export { getListing } from './routes.js';
export { markdownAssetIdsResolved, markdownImageUrls, renderMarkdown } from './markdown.js';
export { shareFile, shareVariant } from './head.js';
export {
  ANIMATABLE_PROPERTIES,
  DEFAULT_ANIMATION_DURATION,
  MAX_ANIMATION_ITERATIONS,
  MAX_ANIMATION_TIME,
  keyframeValueProblem,
  keyframesName,
  parseEasing,
  previewAnimationCss,
} from './animation.js';
export { MOTION_SCRIPT } from './motion-script.js';
export { playTargets, scrubAnimationCss, type PlayRef, type ScrubAt } from './scrub.js';
export type { MarkdownContext } from './markdown.js';
export type { FeedLink, HtmlDocumentOptions } from './render.js';
export { ASSET_FILE_PATTERN, assetFiles, imageVariants, pictureSources } from './assets.js';
export { DEFAULT_SCENE_CONTROLS, MODEL_FILE_PATTERN, sceneLighting } from './scene.js';
export { LOCK_NOTE, type LockData } from './locked.js';
export type { ImageVariant, PictureSources } from './assets.js';
export { DEFAULT_BREAKPOINTS } from './layout.js';
export { styleValueProblem, tokenValueProblem } from './style.js';
export { TOKEN_CATEGORIES, tokenCategoryFor, tokenGroup, type TokenCategory } from './css.js';
export { INTERACTIVE_KINDS, LEAF_TYPES, type InteractiveKind } from './nodes.js';
export { escapeHtml, normalizeBasePath, sanitizeUrl, withBasePath } from './escape.js';
export type { RenderOptions, RenderResult, RenderWarning, RenderWarningCode } from './types.js';
export type { SceneData, SceneHotspotAction, SceneHotspotData, SceneLighting, SceneVec3, SceneView } from './scene-data.js';
