/**
 * Rendering a page with its motion: `renderPage`, `renderHtmlDocument` and `animationWarnings`. They live apart from
 * `render.ts` so that a bundle using only `renderPageStill` (the editor's canvas) does not carry the motion code.
 */

import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';
import { buildTokenIndex, isRecord, type TokenIndex } from './css.js';
import { MotionSheet } from './motion.js';
import { MAX_RENDERED_NODES, indexChildren, renderRun, walkPage, wrapHtmlDocument, type HtmlDocumentOptions } from './render.js';
import type { RenderOptions, RenderResult, RenderWarning } from './types.js';

/** The page's plays, collected from every node it renders, children first, before any of it is rendered. */
function collectMotion(doc: SiteDocument, pageId: string, tokens: TokenIndex, children: Map<string, Node[]>): MotionSheet {
  const nodes: Node[] = [];
  walkPage(doc, children, pageId, MAX_RENDERED_NODES, (node) => nodes.push(node));
  const motion = new MotionSheet(doc, tokens, children, new Set(nodes.map((node) => node.id)));
  for (const node of nodes) motion.add(node);
  return motion;
}

/**
 * The warnings `renderPage` gives about node `nodeId`'s animations on page `pageId`, for an editor to show beside
 * them without rendering the page.
 */
export function animationWarnings(doc: SiteDocument, pageId: string, nodeId: string): RenderWarning[] {
  if (!isRecord(doc.pages) || !Object.hasOwn(doc.pages, pageId)) return [];
  const ignore = () => {};
  return collectMotion(doc, pageId, buildTokenIndex(doc.tokens, ignore), indexChildren(doc, ignore)).takeWarnings(nodeId);
}

/**
 * Renders one page of a document to an HTML fragment plus the CSS it needs.
 *
 * Pure and deterministic: the same document and options always give the same
 * output, and it needs no DOM, so it runs in the editor, in a browser at
 * runtime, and in Node for static publishing. Bad document data is skipped and
 * reported in `warnings`; this function only throws for invalid *options*.
 */
export function renderPage(doc: SiteDocument, pageId: string, options: RenderOptions = {}): RenderResult {
  return renderRun(doc, pageId, options, collectMotion);
}

/**
 * Renders a page as a complete, standalone HTML document: what a static publisher writes to disk.
 * Uses the page's `title` and `description`, and the viewport meta that makes breakpoints meaningful on phones.
 */
export function renderHtmlDocument(doc: SiteDocument, pageId: string, options: HtmlDocumentOptions = {}): RenderResult {
  const { lang = 'en', feed, motionScript, sceneBootScript, ...renderOptions } = options;
  const result = renderPage(doc, pageId, renderOptions);
  if (result.html === '') return result;

  const page = doc.pages[pageId];
  return wrapHtmlDocument(result, {
    lang,
    title: typeof page?.title === 'string' ? page.title : '',
    description: typeof page?.description === 'string' ? page.description : '',
    feed,
    script: result.motionScript ? motionScript : undefined,
    moduleScript: result.scenes ? sceneBootScript : undefined,
  });
}

