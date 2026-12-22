/**
 * Rendering a page with its motion: `renderPage`, `renderHtmlDocument` and `animationWarnings`. They live apart from
 * `render.ts` so that a bundle using only `renderPageStill` (the editor's canvas) does not carry the motion code.
 */

import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';
import { isRecord } from '@portfolio-blog/document/helpers';
import { buildTokenIndex, type TokenIndex } from './css.js';
import { MotionSheet } from './motion.js';
import { MAX_RENDERED_NODES, indexChildren, renderRun, walkPage, wrapHtmlDocument, type HtmlDocumentOptions } from './render.js';
import { documentMeta } from './head.js';
import type { RenderOptions, RenderResult, RenderWarning } from './types.js';

/**
 * The plays of the nodes `renderPage` renders under `rootId`, children first, collected before any of it renders.
 * `rootId` is a page, or a component's root (`component`, collected after its subtree): in a component, a play may be
 * started by a node anywhere in the document, as the pages that show it decide.
 */
function collect(doc: SiteDocument, rootId: string, tokens: TokenIndex, children: Map<string, Node[]>, component?: Node): MotionSheet {
  const nodes: Node[] = [];
  walkPage(doc, children, rootId, MAX_RENDERED_NODES, (node) => nodes.push(node), component);
  const sources = component ? Object.keys(doc.nodes) : nodes.map((node) => node.id);
  const motion = new MotionSheet(doc, tokens, children, new Set(sources));
  for (const node of nodes) motion.add(node);
  return motion;
}

/** Node `id` when it is a component's root (a detached node), else undefined. */
function componentRoot(doc: SiteDocument, id: string): Node | undefined {
  const node = isRecord(doc.nodes) && Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined;
  return isRecord(node) && node.parentId === null ? node : undefined;
}

/**
 * The warnings `renderPage` gives about node `nodeId`'s animations on page `rootId`, for an editor to show beside
 * them without rendering the page. `rootId` may also be the root of the component the node is in: then they are the
 * warnings any page showing the component would give.
 */
export function animationWarnings(doc: SiteDocument, rootId: string, nodeId: string): RenderWarning[] {
  // A page whose id is also a detached node's is the page: its own children render, whatever that node is.
  const page = isRecord(doc.pages) && Object.hasOwn(doc.pages, rootId);
  const component = page ? undefined : componentRoot(doc, rootId);
  if (!page && !component) return [];
  const ignore = () => {};
  return collect(doc, rootId, buildTokenIndex(doc.tokens, ignore), indexChildren(doc, ignore), component).takeWarnings(nodeId);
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
  return renderRun(doc, pageId, options, collect);
}

/**
 * Renders a page as a complete, standalone HTML document: what a static publisher writes to disk.
 * Uses the page's `title` and `description` (see `head.ts` for the site's name, description, icon and share
 * metadata), and the viewport meta that makes breakpoints meaningful on phones.
 */
export function renderHtmlDocument(doc: SiteDocument, pageId: string, options: HtmlDocumentOptions = {}): RenderResult {
  const { lang = 'en', feed, motionScript, sceneBootScript, ...renderOptions } = options;
  const result = renderPage(doc, pageId, renderOptions);
  if (result.html === '') return result;

  const page = doc.pages[pageId];
  const subject = { title: typeof page?.title === 'string' ? page.title : '', description: page?.description, type: 'website' as const, image: page?.image };
  return wrapHtmlDocument(result, {
    lang,
    ...documentMeta(doc, subject, options),
    feed,
    script: result.motionScript ? motionScript : undefined,
    moduleScript: result.scenes ? sceneBootScript : undefined,
  });
}

