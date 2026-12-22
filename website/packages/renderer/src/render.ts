import { isLinkBlock, isRecord, own } from '@portfolio-blog/document/helpers';
import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';
import type { MotionSheet } from './motion.js';
import { buildTokenIndex, type TokenIndex } from './css.js';
import { escapeCssString, escapeHtml, nodeSelector, normalizeBasePath, sanitizeUrl, tag } from './escape.js';
import { DEFAULT_FLOW, flowDeclarations, flowItemDeclarations, resolveFlow } from './flow.js';
import { buildBreakpoints, containmentHeights, rectDeclarations, resolveRects, type ResolvedRect } from './layout.js';
import { LEAF_TYPES, renderElement, type NodeContext } from './nodes.js';
import { Stylesheet } from './stylesheet.js';
import { lockCss } from './locked.js';
import { sceneCss } from './scene.js';
import { chromeCss, renderChrome, type Chrome, type ChromeMode, type Region } from './chrome.js';
import type { Current } from './site-nav.js';
import { resolveStyles } from './style.js';
import type { RenderOptions, RenderResult, RenderWarning } from './types.js';

/** Deepest nesting rendered. Guards the call stack against pathological or hostile documents. */
const MAX_DEPTH = 200;

/**
 * Most nodes one page renders, counting each component instance's copy of the component. Components
 * can hold instances of other components, so a small document can expand exponentially (47 nodes, four
 * instances per level, nine levels deep, made 47 MB of HTML). Past this budget the rest is skipped with a
 * `node-budget` warning. Real pages render a few hundred nodes.
 */
export const MAX_RENDERED_NODES = 10_000;

// Simple selectors only: it is placed in front of other selectors, so no commas, braces, or comments.
const SAFE_ROOT_SELECTOR = /^[A-Za-z0-9_\s.#:[\]="'>~+*-]+$/;

function orderOf(node: Node): number {
  return typeof node.order === 'number' && Number.isFinite(node.order) ? node.order : Number.MAX_SAFE_INTEGER;
}

/** Siblings in document order: by `order`, then id, so output never depends on object key order. */
function compareSiblings(a: Node, b: Node): number {
  const byOrder = orderOf(a) - orderOf(b);
  if (byOrder !== 0) return byOrder < 0 ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function indexChildren(doc: SiteDocument, warn: (warning: RenderWarning) => void): Map<string, Node[]> {
  const children = new Map<string, Node[]>();
  for (const node of Object.values(doc.nodes ?? {})) {
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.parentId !== 'string') {
      // Detached nodes (parentId null) are not part of any page; anything else malformed is reported.
      if (isRecord(node) && node.parentId !== null && node.parentId !== undefined) {
        warn({ code: 'invalid-node', message: 'A node without a string id/parentId was skipped.' });
      }
      continue;
    }
    const siblings = children.get(node.parentId);
    if (siblings) siblings.push(node);
    else children.set(node.parentId, [node]);
  }
  for (const siblings of children.values()) siblings.sort(compareSiblings);
  return children;
}

const pageSelector = (id: string) => `[data-page-id="${escapeCssString(id)}"]`;

/** Everything the traversal shares, so each node renders with a plain function call. */
interface Run extends NodeContext {
  tokens: TokenIndex;
  breakpoints: ReadonlyMap<string, number>;
  children: Map<string, Node[]>;
  sheet: Stylesheet;
  /** The page's animation rules and keyframes, collected before it renders; null for a still render. */
  motion: MotionSheet | null;
  visited: Set<string>;
  /** Components already rendered once: their CSS is in the sheet, so later instances add none. */
  styledComponents: Set<string>;
  /**
   * Components already rendered once in this run, whose warnings are given: later instances repeat none. Apart from
   * `styledComponents`, which the site header and footer share with the page, so the site's warnings are its own.
   */
  warnedComponents: Set<string>;
  /** The components being rendered, outermost first, to stop one that contains itself. */
  expanding: readonly string[];
  /** Shared by the whole render, component instances included. */
  budget: { left: number; warned: boolean; warn: (warning: RenderWarning) => void };
}

/** Takes one node from the budget, or warns (once) that it is spent. */
function spend(budget: Run['budget'], nodeId: string): boolean {
  if (budget.left > 0) {
    budget.left -= 1;
    return true;
  }
  if (!budget.warned) {
    budget.warned = true;
    budget.warn({
      code: 'node-budget',
      message: `The page would render more than ${MAX_RENDERED_NODES} nodes (components inside components multiply); the rest was skipped.`,
      nodeId,
    });
  }
  return false;
}

/** Component `id`: a detached node (`parentId: null`), or undefined. */
function detachedNode(doc: SiteDocument, id: string): Node | undefined {
  const component = id !== '' && isRecord(doc.nodes) ? own(doc.nodes, id) : undefined;
  return isRecord(component) && component.parentId === null ? component : undefined;
}

/** The component a `component` node shows, or undefined. */
function componentOf(doc: SiteDocument, node: Node): { id: string; component: Node | undefined } {
  const props = isRecord(node.properties) ? node.properties : {};
  const id = typeof props.component === 'string' ? props.component : '';
  return { id, component: detachedNode(doc, id) };
}

/** A sheet that keeps nothing, for repeat renders of a component whose rules are already written. */
const DISCARD = { add() {} } as unknown as Stylesheet;

interface Rendered {
  html: string;
  /** The rects of the child nodes that are positioned, for sizing the parent. */
  laidOut: ResolvedRect[][];
}

/**
 * Renders the children of `parentId`, in order, and reports which of them have rects.
 * `inFlow` says the parent is a flow container, so the children are its flex items.
 */
function renderChildren(parentId: string, depth: number, run: Run, inFlow = false): Rendered {
  const out: Rendered = { html: '', laidOut: [] };
  for (const child of run.children.get(parentId) ?? []) {
    if (run.visited.has(child.id)) {
      run.warn({ code: 'cycle', message: `Node "${child.id}" appears more than once in the tree; the repeat was skipped.`, nodeId: child.id });
      continue;
    }
    if (depth >= MAX_DEPTH) {
      run.warn({ code: 'depth-limit', message: `Nesting deeper than ${MAX_DEPTH} levels was skipped.`, nodeId: child.id });
      continue;
    }
    if (!spend(run.budget, child.id)) break;
    run.visited.add(child.id);
    const { html, rects } = renderNode(child, depth, run, inFlow);
    out.html += html;
    if (rects.length > 0) out.laidOut.push(rects);
  }
  return out;
}

/** Emits the rules that make `selector` contain absolutely-positioned children. */
function containChildren(selector: string, laidOut: ResolvedRect[][], sheet: Stylesheet): string[] {
  if (laidOut.length === 0) return [];
  const heights = containmentHeights(laidOut);
  for (const [width, height] of heights) {
    if (width > 0) sheet.add(width, selector, [`min-height: ${height}px`]);
  }
  const base = heights.get(0);
  return ['position: relative', ...(base === undefined ? [] : [`min-height: ${base}px`])];
}

/**
 * The content of a component instance: the component it names (a detached node, `parentId: null`,
 * and its subtree), rendered in place. Every instance shares the component's ids and so its CSS,
 * which is written once. The component's own `layout` is ignored; the instance is what is placed.
 */
function renderInstance(node: Node, depth: number, run: Run): string {
  const { id, component } = componentOf(run.doc, node);
  if (component) return renderInstanceOf(id, component, depth, run, node.id);
  run.warn({
    code: 'missing-component',
    message: id === '' ? 'A component instance does not say which component it shows.' : `Component "${id}" does not exist; the instance is empty.`,
    nodeId: node.id,
  });
  return '';
}

/**
 * A component (a detached node and its subtree) rendered in place, for an instance (`nodeId`) or the site header or
 * footer. Its CSS is written once per sheet, its own `layout` is ignored, and one that contains itself stops there.
 */
function renderInstanceOf(id: string, component: Node, depth: number, run: Run, nodeId?: string): string {
  if (run.expanding.includes(id)) {
    run.warn({ code: 'cycle', message: `Component "${id}" contains an instance of itself; the repeat was skipped.`, ...(nodeId === undefined ? {} : { nodeId }) });
    return '';
  }
  if (!spend(run.budget, id)) return '';
  const first = !run.styledComponents.has(id);
  run.styledComponents.add(id);
  const warned = run.warnedComponents.has(id);
  run.warnedComponents.add(id);
  const inner: Run = {
    ...run,
    // A repeat adds no CSS and repeats no warnings: both were produced by the first instance.
    sheet: first ? run.sheet : DISCARD,
    warn: warned ? () => {} : run.warn,
    visited: new Set([id]),
    expanding: [...run.expanding, id],
  };
  return renderNode({ ...component, layout: undefined }, depth + 1, inner, false).html;
}

/** The last of `items` (sorted by `minWidth`) that applies at `width`. */
function inEffectAt<T extends { minWidth: number }>(items: readonly T[], width: number): T | undefined {
  let effective: T | undefined;
  for (const item of items) if (item.minWidth <= width) effective = item;
  return effective;
}

function renderNode(node: Node, depth: number, run: Run, inFlow: boolean): { html: string; rects: ResolvedRect[] } {
  const isLeaf = LEAF_TYPES.has(node.type);
  // Leaves have no children to arrange, so their `flow` is not read.
  const flow = isLeaf ? [] : resolveFlow(node.flow, run.breakpoints, node.id, run.warn);
  const isFlow = flow.length > 0;
  const childRun = isLinkBlock(node) ? { ...run, insideLink: true } : run;
  // A leaf's children are not rendered at all, so they spend no budget and add no CSS, scenes or warnings.
  const rendered: Rendered = isLeaf ? { html: '', laidOut: [] } : renderChildren(node.id, depth + 1, childRun, isFlow);
  if (isLeaf && (run.children.get(node.id)?.length ?? 0) > 0) {
    run.warn({ code: 'ignored-children', message: `A "${node.type}" node cannot contain children; they were not rendered.`, nodeId: node.id });
  }

  const selector = nodeSelector(node.id);
  const rects = resolveRects(node.layout, run.breakpoints, node.id, run.warn);
  // A flow container's children are in flow and size it themselves; only other containers need containment.
  const base: string[] = isLeaf || isFlow ? [] : containChildren(selector, rendered.laidOut, run.sheet);

  // Style first, so that at each width the rect and flow rules written after it win.
  const styles = resolveStyles(node, run.breakpoints, run.tokens, run.warn);
  for (const style of styles) {
    if (style.minWidth === 0) base.push(...style.declarations);
    else run.sheet.add(style.minWidth, selector, style.declarations);
  }
  // Widths where a responsive style starts: the rect and flow in effect there are written again
  // after it, so a style for a wider breakpoint cannot override a narrower rect or flow rule.
  const styleWidths = styles.map((style) => style.minWidth).filter((width) => width > 0);

  // The rect wins over any style, and a wider breakpoint's rect over a narrower one's. In a flow
  // container the rect only sizes the child; the flow places it.
  const rectCss = (rect: ResolvedRect) => (inFlow ? flowItemDeclarations(rect, isFlow) : rectDeclarations(rect, isFlow));
  for (const rect of rects) {
    if (rect.minWidth === 0) base.push(...rectCss(rect));
    else run.sheet.add(rect.minWidth, selector, rectCss(rect));
  }
  for (const width of styleWidths) {
    const effective = inEffectAt(rects, width);
    if (effective && effective.minWidth !== width) run.sheet.add(width, selector, rectCss(effective));
  }
  // Flow rules win over style too. Below the first rule the container uses the defaults.
  if (isFlow) {
    if (flow[0]!.minWidth > 0) base.push(...flowDeclarations(DEFAULT_FLOW));
    for (const rule of flow) {
      if (rule.minWidth === 0) base.push(...flowDeclarations(rule));
      else run.sheet.add(rule.minWidth, selector, flowDeclarations(rule));
    }
    for (const width of styleWidths) {
      const effective = inEffectAt(flow, width);
      if (effective?.minWidth !== width) run.sheet.add(width, selector, flowDeclarations(effective ?? DEFAULT_FLOW));
    }
  }
  run.sheet.add(0, selector, base);
  for (const warning of run.motion?.takeWarnings(node.id) ?? []) run.warn(warning);

  const inner = node.type === 'component' ? renderInstance(node, depth, run) : isLeaf ? '' : rendered.html;
  return { html: renderElement(node, inner, run, rects), rects };
}

/**
 * Walks the nodes `renderPage` renders for `pageId`, as `renderChildren` and `renderInstance` do (not the children of a
 * leaf), and returns how many it entered, stopping once the count passes `limit`. With `root`, `pageId` is that
 * component's root, walked as `renderInstanceOf` renders it: the root too, and none of its children if it is a leaf. `visit` sees each node within the limit after its children and
 * before the content of a component it shows: the order the renderer finishes them in.
 */
export function walkPage(doc: SiteDocument, children: Map<string, Node[]>, pageId: string, limit: number, visit?: (node: Node) => void, root?: Node): number {
  let count = 0;
  const walk = (parentId: string, depth: number, visited: Set<string>, expanding: readonly string[]): void => {
    for (const child of children.get(parentId) ?? []) {
      if (count > limit) return;
      if (visited.has(child.id) || depth >= MAX_DEPTH) continue;
      visited.add(child.id);
      walkNode(child, depth, visited, expanding);
    }
  };
  const walkNode = (node: Node, depth: number, visited: Set<string>, expanding: readonly string[]): void => {
    count += 1;
    const within = count <= limit;
    // A leaf's children are not rendered (see `renderNode`), so they are not walked either.
    if (!LEAF_TYPES.has(node.type)) walk(node.id, depth + 1, visited, expanding);
    if (within) visit?.(node);
    if (node.type !== 'component' || count > limit) return;
    const { id, component } = componentOf(doc, node);
    if (!component || expanding.includes(id)) return;
    walkNode(component, depth + 1, new Set([id]), [...expanding, id]);
  };
  const seen = new Set([pageId]);
  if (root) walkNode(root, 0, seen, [pageId]);
  else walk(pageId, 0, seen, []);
  return count;
}

/**
 * How many nodes `renderPage` renders for `pageId`, counting each component instance's copy of the
 * component, and stopping once the count passes `limit`. The editor can check an edit with it before
 * applying it: a result over {@link MAX_RENDERED_NODES} means part of the page would be skipped.
 */
export function renderedNodeCount(doc: SiteDocument, pageId: string, limit = MAX_RENDERED_NODES): number {
  if (!isRecord(doc) || !isRecord(doc.pages) || !Object.hasOwn(doc.pages, pageId)) return 0;
  return walkPage(doc, indexChildren(doc, () => {}), pageId, limit);
}

/** The pages of `doc` that render more than {@link MAX_RENDERED_NODES} nodes, so are cut short. */
export function pagesOverNodeBudget(doc: SiteDocument): string[] {
  const pages = isRecord(doc) && isRecord(doc.pages) ? Object.keys(doc.pages).sort() : [];
  return pages.filter((pageId) => renderedNodeCount(doc, pageId) > MAX_RENDERED_NODES);
}

export function rootRule(root: string, tokens: TokenIndex, mode: 'media' | 'container'): string {
  const lines = [...tokens.declarations];
  const has = (category: keyof TokenIndex['refs'], key: string) => tokens.refs[category].get(key);
  const background = has('color', 'background');
  const text = has('color', 'textPrimary');
  const font = has('fontFamily', 'sans');
  const size = has('fontSize', 'md');
  const lineHeight = has('lineHeight', 'normal');
  if (background) lines.push(`background: ${background}`);
  if (text) lines.push(`color: ${text}`);
  if (font) lines.push(`font-family: ${font}`);
  if (size) lines.push(`font-size: ${size}`);
  if (lineHeight) lines.push(`line-height: ${lineHeight}`);
  if (mode === 'container') lines.push('container-type: inline-size');
  return `${root} {\n${lines.map((line) => `  ${line};`).join('\n')}\n}`;
}

/** `RenderOptions.now` in ms, or undefined when it is left out. Throws a `TypeError` for an invalid time. */
export function parseNow(now: number | string | undefined): number | undefined {
  if (now === undefined) return undefined;
  const time = typeof now === 'number' ? now : typeof now === 'string' ? Date.parse(now) : Number.NaN;
  if (!Number.isFinite(time)) throw new TypeError(`now must be a time in ms or an ISO timestamp (got ${JSON.stringify(now)}).`);
  return time;
}

/** Validates the options every render function shares. Throws a `TypeError` for invalid ones. */
export function checkOptions(
  options: RenderOptions,
): { root: string; basePath: string; mode: 'media' | 'container'; assetPath: string | undefined; now: number | undefined } {
  const root = options.rootSelector ?? ':root';
  if (!SAFE_ROOT_SELECTOR.test(root) || root.includes('*/')) {
    throw new TypeError(`rootSelector must be a simple selector (got ${JSON.stringify(root)}).`);
  }
  const basePath = options.basePath === undefined ? '' : normalizeBasePath(options.basePath);
  if (basePath === null) {
    throw new TypeError(`basePath must be a path like "/blog" (got ${JSON.stringify(options.basePath)}).`);
  }
  let assetPath: string | undefined;
  if (options.assetPath !== undefined) {
    const normalized = normalizeBasePath(options.assetPath);
    if (normalized === null || normalized === '') {
      throw new TypeError(`assetPath must be a folder path like "/assets" (got ${JSON.stringify(options.assetPath)}).`);
    }
    assetPath = normalized;
  }
  return { root, basePath, mode: options.responsive ?? 'media', assetPath, now: parseNow(options.now) };
}

/**
 * The token variables and base typography on `root`, and a zero-specificity reset under it.
 * `:where()` gives the reset zero specificity, so any node style beats it. Without it, `.root p`
 * would outrank a node's `[data-node-id]` rule and silently zero every margin set on text.
 */
export function baseCss(root: string, tokens: TokenIndex, mode: 'media' | 'container'): string {
  const scope = `:where(${root})`;
  const reset =
    `${scope} *, ${scope} *::before, ${scope} *::after { box-sizing: border-box; }\n` +
    `${scope} :where(p, h1, h2, h3, h4, h5, h6) { margin: 0; }\n` +
    // A link block is a block that happens to be a link: it keeps the look of what is inside it.
    `${scope} :where(a.pb-interactive) { display: block; color: inherit; text-decoration: none; }\n` +
    `${scope} :where(.pb-summary) { cursor: pointer; }\n` +
    // The <picture> around a responsive image only chooses the file; the <img> is the box that is laid out.
    `${scope} :where(.pb-picture) { display: contents; }`;
  return `${rootRule(root, tokens, mode)}\n${reset}`;
}

/**
 * `renderPage` without motion: no animation rules, no marks for the motion script and no warnings about
 * animations, as for a canvas that holds the page still. It leaves the animation code out of a bundle that only
 * uses this.
 */
export function renderPageStill(doc: SiteDocument, pageId: string, options: RenderOptions = {}): RenderResult {
  return renderRun(doc, pageId, options, null);
}

/** Collects a page's plays before it renders (`collect` in `page.ts`). */
export type MotionCollector = (doc: SiteDocument, pageId: string, tokens: TokenIndex, children: Map<string, Node[]>) => MotionSheet;

/**
 * Renders a page, with its motion when `collect` is given. Only `renderPage` (in `page.ts`, a module of its own)
 * passes it, so a bundle that only renders still (the editor's canvas) leaves the motion code out: a bundler keeps or
 * drops whole modules' worth of shared code, so the motion code must not be reachable from this one.
 */
export function renderRun(doc: SiteDocument, pageId: string, options: RenderOptions, collect: MotionCollector | null): RenderResult {
  const setup = checkOptions(options);
  const warnings: RenderWarning[] = [];
  const warn = (warning: RenderWarning) => warnings.push(warning);

  const page = isRecord(doc.pages) ? own(doc.pages, pageId) : undefined;
  if (!page) {
    warn({ code: 'missing-page', message: `Page "${pageId}" does not exist.` });
    return { html: '', css: '', warnings };
  }

  const tokens = buildTokenIndex(doc.tokens, warn);
  const children = indexChildren(doc, warn);
  const motion = collect?.(doc, pageId, tokens, children) ?? null;
  const current: Current = { route: typeof page.route === 'string' ? page.route : '', page: pageId };
  const base = { ...setup, breakpoints: buildBreakpoints(options.breakpoints), tokens, children, warn, current, sceneWasm: options.sceneWasm };
  const run = newRun(doc, base, motion);
  run.visited.add(pageId);

  const body = renderChildren(pageId, 0, run);
  const selector = pageSelector(pageId);
  run.sheet.add(0, selector, containChildren(selector, body.laidOut, run.sheet));

  const shared = { sheet: run.sheet, styledComponents: run.styledComponents, pageNavs: run.navs!.found };
  const chrome = siteChrome(doc, { ...base, ...shared, chrome: options.chrome ?? 'on', layout: page.layout });
  const main = tag('main', { 'data-page-id': pageId, class: 'pb-page' }, body.html);
  const runtime = runtimeParts(setup.root, { scenes: run.scenes!.found || chrome.scenes, locks: run.locks!.found || chrome.locks });
  // With a header or footer, the page's plays are kept to <main>: the copies of a component there do not play.
  const motionCss = motion?.toCss(chrome.before === '' && chrome.after === '' ? undefined : `main${selector}`);
  const css = [baseCss(setup.root, tokens, setup.mode), chrome.css, runtime.css, run.sheet.toCss(setup.mode), motionCss].filter(Boolean).join('\n');
  return { html: aroundMain(chrome, main), css, warnings, ...(motion?.needsScript ? { motionScript: true as const } : {}), ...runtime.flags };
}

/**
 * The CSS and result flags of what needs a runtime on the page: 3D scenes (the scene runtime) and locked blocks (the
 * puzzle runtime).
 */
export function runtimeParts(root: string, found: { scenes: boolean; locks: boolean }): { css: string; flags: Pick<RenderResult, 'scenes' | 'locks'> } {
  const scope = `:where(${root})`;
  return {
    css: [found.scenes ? sceneCss(scope) : '', found.locks ? lockCss(scope) : ''].filter(Boolean).join('\n'),
    flags: { ...(found.scenes ? { scenes: true as const } : {}), ...(found.locks ? { locks: true as const } : {}) },
  };
}

/** What a render starts from: the checked options, the document's tokens and node tree, and what is being rendered. */
interface RunSetup {
  basePath: string;
  assetPath: string | undefined;
  sceneWasm?: string | undefined;
  breakpoints: ReadonlyMap<string, number>;
  tokens: TokenIndex;
  children: Map<string, Node[]>;
  warn: (warning: RenderWarning) => void;
  current: Current;
}

/** A fresh traversal state, with a node budget, a stylesheet and components of its own. */
function newRun(doc: SiteDocument, setup: RunSetup, motion: MotionSheet | null): Run {
  return {
    doc,
    warn: setup.warn,
    basePath: setup.basePath,
    ...(setup.assetPath === undefined ? {} : { assetPath: setup.assetPath }),
    tokens: setup.tokens,
    breakpoints: setup.breakpoints,
    children: setup.children,
    sheet: new Stylesheet(),
    motion,
    ...(motion ? { inViewNodes: motion.inView, toggleNodes: motion.toggles } : {}),
    ...(setup.sceneWasm === undefined ? {} : { sceneWasm: setup.sceneWasm }),
    scenes: { found: false },
    locks: { found: false },
    navs: { found: false },
    current: setup.current,
    visited: new Set(),
    styledComponents: new Set(),
    warnedComponents: new Set(),
    expanding: [],
    budget: { left: MAX_RENDERED_NODES, warned: false, warn: setup.warn },
  };
}

/**
 * `main` (a `<main>` element) with the header before it and the footer after it, and the skip link's target on it:
 * focusable from script only (`tabindex="-1"`), so following the link moves focus there in every engine.
 */
export function aroundMain(chrome: Chrome, main: string): string {
  return chrome.before + (chrome.skip ? main.replace(/^<main /, '<main id="pb-main" tabindex="-1" ') : main) + chrome.after;
}

/** What the site header and footer render with. */
export interface ChromeSetup extends RunSetup {
  root: string;
  mode: 'media' | 'container';
  chrome: ChromeMode;
  /** The page's `layout`; undefined for posts, listings and tag pages. */
  layout?: unknown;
  /** A page's stylesheet and rendered components: a component the page shows too then gets its CSS once. */
  sheet?: Stylesheet;
  styledComponents?: Set<string>;
  /** Set when the page has a `nav` node, which needs the navigation's CSS. */
  pageNavs?: boolean;
}

/** Whether `component` or a node in it has plays, which the header and footer do not play. */
function hasPlays(doc: SiteDocument, children: Map<string, Node[]>, component: Node): boolean {
  const animated = (node: Node) => Array.isArray(node.animations) && node.animations.length > 0;
  let found = false;
  walkPage(doc, children, component.id, MAX_RENDERED_NODES, (node) => (found ||= animated(node)), component);
  return found;
}

/**
 * The site header and footer (see `chrome.ts`), rendered with a budget of {@link MAX_RENDERED_NODES} nodes of their
 * own and no motion, their warnings marked `site`. `css` holds the header's, footer's and navigation's rules, and the
 * components' rules unless they go into the page's `sheet`.
 */
export function siteChrome(doc: SiteDocument, chromeSetup: ChromeSetup): Chrome & { css: string; scenes: boolean; locks: boolean } {
  // Whatever the header and footer warn about is the same on every page.
  const setup = { ...chromeSetup, warn: (warning: RenderWarning) => chromeSetup.warn({ ...warning, site: true }) };
  const run = newRun(doc, setup, null);
  if (setup.sheet) run.sheet = setup.sheet;
  if (setup.styledComponents) run.styledComponents = setup.styledComponents;
  const component = (id: string, region: Region) => {
    const node = detachedNode(doc, id);
    // A nav in the footer is not a second "Main" navigation.
    const inRegion = region === 'footer' ? { ...run, navLabel: 'Footer' } : run;
    return node ? { html: renderInstanceOf(id, node, 0, inRegion), animated: hasPlays(doc, setup.children, node) } : null;
  };
  const chrome = renderChrome({ ...setup, doc, component }, setup.layout);
  const styled = chrome.before !== '' || chrome.after !== '' || run.navs!.found || setup.pageNavs === true;
  const css = [styled ? chromeCss(setup.root) : '', setup.sheet ? '' : run.sheet.toCss(setup.mode)].filter(Boolean).join('\n');
  return { ...chrome, css, scenes: run.scenes!.found, locks: run.locks!.found };
}

/** A feed a page advertises in its head, so browsers and feed readers can find it. */
export interface FeedLink {
  /** The feed's absolute address, e.g. `https://example.com/feed.xml`. */
  href: string;
  /** The feed's name, e.g. the blog's title. */
  title: string;
}

export interface HtmlDocumentOptions extends RenderOptions {
  /** `lang` attribute for the `<html>` element. Defaults to `en`. */
  lang?: string;
  /** An RSS feed to link from the head (`<link rel="alternate" type="application/rss+xml">`). */
  feed?: FeedLink;
  /**
   * Where the host serves `MOTION_SCRIPT`, e.g. `/assets/motion.0123456789ab.js` (used as given: put any base path in
   * front). Pages that need it (`RenderResult.motionScript`) load it with a `<script src>` in their head; other pages
   * do not.
   */
  motionScript?: string;
  /**
   * Where the host serves the scene runtime's boot script (`assets/scene-boot.<h>.js`), used as given. Pages with a 3D
   * scene load it as a module script (deferred, so it runs once the page is parsed); other pages do not.
   */
  sceneBootScript?: string;
  /**
   * Where the host serves the puzzle runtime's boot script (`assets/puzzle-boot.<h>.js`), used as given. Pages with a
   * locked block load it as a module script; other pages do not.
   */
  lockBootScript?: string;
  /**
   * The site's absolute address: its origin and base path, without a trailing slash, e.g. `https://example.com/blog`.
   * With `canonical`, pages get a canonical link, Open Graph and a Twitter card, whose addresses must be absolute.
   */
  siteUrl?: string;
  /** This page's absolute address, as in the sitemap, e.g. `https://example.com/blog/about`. */
  canonical?: string;
}

/** The runtimes' boot scripts a rendered page needs, from where `options` says they are served. */
export const moduleScripts = (result: RenderResult, options: HtmlDocumentOptions): (string | undefined)[] => [
  result.scenes ? options.sceneBootScript : undefined,
  result.locks ? options.lockBootScript : undefined,
];

/** Puts a rendered fragment and its CSS into a complete HTML document with a title and meta description. */
export function wrapHtmlDocument(
  result: RenderResult,
  meta: {
    lang: string;
    title: string;
    description?: string | null;
    feed?: FeedLink | undefined;
    script?: string | undefined;
    /** Module scripts to load (deferred); those left undefined are not. */
    moduleScripts?: readonly (string | undefined)[];
    /** Lines to add after the description, each starting with a newline (see `head.ts`). Not escaped here. */
    head?: string;
  },
): RenderResult {
  const description = typeof meta.description === 'string' && meta.description !== ''
    ? `\n<meta name="description" content="${escapeHtml(meta.description)}">`
    : '';
  const feedHref = meta.feed === undefined ? null : sanitizeUrl(meta.feed.href);
  const feed = meta.feed !== undefined && feedHref !== null && /^https?:\/\//i.test(feedHref)
    ? `\n<link rel="alternate" type="application/rss+xml" title="${escapeHtml(meta.feed.title)}" href="${escapeHtml(feedHref)}">`
    : '';
  // Same-origin and external, so it runs under a `script-src 'self'` policy. Not deferred: see `MOTION_SCRIPT`.
  const scriptUrl = meta.script === undefined ? null : sanitizeUrl(meta.script);
  const moduleUrls = (meta.moduleScripts ?? []).map((url) => (url === undefined ? null : sanitizeUrl(url))).filter((url) => url !== null);
  const script = (scriptUrl === null ? '' : `\n<script src="${escapeHtml(scriptUrl)}"></script>`)
    + moduleUrls.map((url) => `\n<script type="module" src="${escapeHtml(url)}"></script>`).join('');
  const html =
    `<!doctype html>\n<html lang="${escapeHtml(meta.lang)}">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${escapeHtml(meta.title)}</title>${description}${meta.head ?? ''}${feed}${script}\n` +
    `<style>\n${result.css}\n</style>\n</head>\n<body>\n${result.html}\n</body>\n</html>\n`;
  return { ...result, html };
}
