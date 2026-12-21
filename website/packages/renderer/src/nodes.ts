/**
 * Node -> HTML element. Each function returns a string and escapes everything it
 * takes from the document; attribute names and tag names are always ours.
 */

import { isRecord, own } from '@portfolio-blog/document/helpers';
import type { Node, SiteDocument } from '@portfolio-blog/schema-ts';
import { pictureHtml, pictureSources, type PictureSources } from './assets.js';
import { formatNumber, isSafeCssValue } from './css.js';
import { escapeHtml, sanitizeUrl, tag, withBasePath } from './escape.js';
import type { ResolvedRect } from './layout.js';
import { renderScene } from './scene.js';
import { navItems, navLinks, type Current } from './site-nav.js';
import type { RenderWarning } from './types.js';

export interface NodeContext {
  doc: SiteDocument;
  warn(warning: RenderWarning): void;
  /** Normalised base path (`''` or `/blog`), put in front of root-relative URLs. */
  basePath: string;
  /** Set inside a link block, where another link would be invalid HTML (a link inside a link). */
  insideLink?: boolean;
  /**
   * Where asset files are served from, as a root-relative folder (`/assets`), or `undefined` to use the URLs the
   * asset pipeline gave them. See `RenderOptions.assetPath`.
   */
  assetPath?: string;
  /** Sources of `in-view` plays, marked `data-pb-in-view` for the motion script that starts them. */
  inViewNodes?: ReadonlySet<string>;
  /** Buttons that start `click` plays, marked `data-pb-toggle` for the motion script that toggles them. */
  toggleNodes?: ReadonlySet<string>;
  /** Where the host serves the scene-interaction Wasm (`RenderOptions.sceneWasm`). */
  sceneWasm?: string;
  /** Set when the page has a scene the viewer can enhance, so the boot script and scene CSS are added. */
  scenes?: { found: boolean };
  /** What is being rendered, so a `nav` node can mark the link to it with `aria-current`. */
  current?: Current;
  /** Set when a `nav` node renders, so the navigation's CSS is added. */
  navs?: { found: boolean };
  /** What a `nav` node without a label of its own is called: "Footer" in the site footer, "Main" elsewhere. */
  navLabel?: string;
}

/** A URL from the document, checked and with the base path applied; `null` if its scheme is not allowed. */
function siteUrl(raw: unknown, ctx: NodeContext): string | null {
  const url = sanitizeUrl(raw);
  return url === null ? null : withBasePath(url, ctx.basePath);
}

const KNOWN_TYPES = new Set<string>([
  'root', 'frame', 'section', 'container', 'text', 'heading',
  'image', 'button', 'vector', 'model3d', 'component', 'interactive', 'nav', 'locked',
]);

/**
 * Types that render their own content and have no place for children. A `component` node is an
 * instance: its content is the component it names, so children of its own are not rendered.
 */
export const LEAF_TYPES: ReadonlySet<string> = new Set<string>(['text', 'heading', 'image', 'button', 'vector', 'model3d', 'component', 'nav', 'locked']);

/** The kinds an `interactive` node can be. Both work without JavaScript. */
export const INTERACTIVE_KINDS = ['link', 'disclosure'] as const;
export type InteractiveKind = (typeof INTERACTIVE_KINDS)[number];

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Text with newlines kept as line breaks. */
function multiline(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, '<br>');
}

/** An image node's picture: its responsive sources when it shows a processed asset, or a single URL. */
function imageSource(node: Node, props: Record<string, unknown>, ctx: NodeContext): PictureSources | undefined {
  const assetId = str(props.assetId);
  let candidate: unknown = props.src;
  if (assetId !== undefined) {
    const asset = own(ctx.doc.assets, assetId);
    if (!asset) ctx.warn({ code: 'invalid-node', message: `Image references missing asset "${assetId}".`, nodeId: node.id });
    else {
      const picture = pictureSources(asset, ctx.basePath, ctx.assetPath);
      if (picture) return picture;
      candidate = asset.url;
    }
  }
  if (candidate === undefined || candidate === '') return undefined;
  const url = siteUrl(candidate, ctx);
  if (url === null) {
    ctx.warn({ code: 'invalid-url', message: 'Image URL uses a disallowed scheme and was dropped.', nodeId: node.id });
    return undefined;
  }
  return { src: url, sources: [] };
}

/**
 * The `sizes` attribute for an image laid out by `rects`: its width in px at each breakpoint, widest first, so
 * the browser fetches the smallest file that is sharp at that width. Without a base rect it is the viewport width.
 */
export function imageSizes(rects: readonly ResolvedRect[]): string {
  const entries: string[] = [];
  let fallback = '100vw';
  for (const rect of [...rects].sort((a, b) => b.minWidth - a.minWidth)) {
    const width = `${formatNumber(Math.max(1, rect.width))}px`;
    if (rect.minWidth === 0) fallback = width;
    else entries.push(`(min-width: ${formatNumber(rect.minWidth)}px) ${width}`);
  }
  return [...entries, fallback].join(', ');
}

const VIEWBOX = /^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){3}$/;
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9\s,.+\-eE]*$/;

function paint(value: unknown): string | undefined {
  const text = str(value)?.trim();
  return text !== undefined && isSafeCssValue(text) ? text : undefined;
}

const FILL_RULES: readonly string[] = ['nonzero', 'evenodd'];
const LINE_CAPS: readonly string[] = ['butt', 'round', 'square'];
const LINE_JOINS: readonly string[] = ['miter', 'round', 'bevel'];

/** Whether `formatNumber` writes `value` as a number: beyond about 1e305 its rounding overflows to Infinity. */
const formattable = (value: number) => Number.isFinite(value * 1000);

/** `value` as an SVG attribute, or undefined when it is not a number `formatNumber` can write. */
function svgNumber(value: unknown): string | undefined {
  const number = finite(value);
  return number !== undefined && formattable(number) ? formatNumber(number) : undefined;
}

const PATH_NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/gi;

/** Whether a browser reads `text` as a finite number: `1e999`, or 400 digits, would be Infinity. */
const readsFinite = (text: string) => Number.isFinite(Number(text));

/** Whether every number in path data reads as finite. */
const finitePathNumbers = (d: string) => [...d.matchAll(PATH_NUMBER)].every(([text]) => readsFinite(text));

/** A viewBox of four numbers, each finite once read. */
const isViewBox = (value: string) => VIEWBOX.test(value) && value.split(/\s+/).every(readsFinite);

/**
 * SVG's `rotate(r cx cy)` for a shape turned `degrees` clockwise about `(cx, cy)`, the centre of its unrotated box
 * (the vector geometry turns it about the same centre; `test/vector-rotation.json` pins both), with the angle
 * brought into (-180, 180]. Nothing for no turn, or for a centre too far out to write.
 */
function rotation(degrees: number | undefined, cx: number, cy: number): string | undefined {
  if (degrees === undefined || !formattable(cx) || !formattable(cy)) return undefined;
  const turned = ((degrees % 360) + 360) % 360;
  const angle = formatNumber(turned > 180 ? turned - 360 : turned);
  return angle === '0' ? undefined : `rotate(${angle} ${formatNumber(cx)} ${formatNumber(cy)})`;
}

function pointPairs(value: unknown): [number, number][] | null {
  if (!Array.isArray(value)) return null;
  const pairs: [number, number][] = [];
  for (const point of value as unknown[]) {
    if (!Array.isArray(point) || point.length < 2) return null;
    const [x, y] = point as unknown[];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    pairs.push([x, y]);
  }
  return pairs;
}

function shapeElement(shape: unknown, node: Node, ctx: NodeContext): string {
  const skip = (reason: string) => {
    ctx.warn({ code: 'invalid-shape', message: `A vector shape was skipped: ${reason}.`, nodeId: node.id });
    return '';
  };
  if (!isRecord(shape)) return skip('it is not an object');

  /** `value`, or a warning that the field was dropped when it was given but is not acceptable. */
  const checked = <T>(key: string, value: T | undefined): T | undefined => {
    const raw = shape[key];
    if (value === undefined && raw !== undefined && raw !== null) {
      ctx.warn({ code: 'invalid-shape', message: `A vector shape's ${key} was rejected and dropped.`, nodeId: node.id });
    }
    return value;
  };
  const oneOf = (key: string, allowed: readonly string[]) => {
    const raw = shape[key];
    return checked(key, typeof raw === 'string' && allowed.includes(raw) ? raw : undefined);
  };
  /** A numeric field, or a warning that it was dropped when it was given but cannot be written (too big). */
  const num = (key: string) => checked(key, svgNumber(shape[key]));
  const look = {
    fill: checked('fill', paint(shape.fill)),
    stroke: checked('stroke', paint(shape.stroke)),
    'stroke-width': num('strokeWidth'),
    'fill-rule': oneOf('fillRule', FILL_RULES),
    'stroke-linecap': oneOf('strokeLinecap', LINE_CAPS),
    'stroke-linejoin': oneOf('strokeLinejoin', LINE_JOINS),
  };
  // Only rects and ellipses keep a rotation; the editor turns other shapes by moving their points.
  const degrees = shape.type === 'rect' || shape.type === 'ellipse' ? checked('rotation', finite(shape.rotation)) : undefined;
  switch (shape.type) {
    case 'rect':
      return tag('rect', {
        x: num('x'), y: num('y'), width: num('width'), height: num('height'),
        rx: num('rx'), ry: num('ry'), ...look,
        transform: rotation(degrees, (finite(shape.x) ?? 0) + (finite(shape.width) ?? 0) / 2, (finite(shape.y) ?? 0) + (finite(shape.height) ?? 0) / 2),
      });
    case 'ellipse': {
      const radius = num('radius');
      return tag('ellipse', {
        cx: num('cx'), cy: num('cy'),
        rx: num('rx') ?? radius, ry: num('ry') ?? radius, ...look,
        transform: rotation(degrees, finite(shape.cx) ?? 0, finite(shape.cy) ?? 0),
      });
    }
    case 'line': {
      const points = pointPairs(shape.points);
      const [from, to] = points ?? [];
      if (!from || !to) return skip('a line needs two points');
      if (![...from, ...to].every(formattable)) return skip('a point is too far out to draw');
      return tag('line', {
        x1: formatNumber(from[0]), y1: formatNumber(from[1]),
        x2: formatNumber(to[0]), y2: formatNumber(to[1]), ...look,
      });
    }
    case 'polygon': {
      const points = pointPairs(shape.points);
      if (!points || points.length < 3) return skip('a polygon needs at least three points');
      if (!points.flat().every(formattable)) return skip('a point is too far out to draw');
      return tag('polygon', { points: points.map(([x, y]) => `${formatNumber(x)},${formatNumber(y)}`).join(' '), ...look });
    }
    case 'path': {
      const d = str(shape.d);
      if (d === undefined || !PATH_DATA.test(d)) return skip('path data is missing or has unexpected characters');
      if (!finitePathNumbers(d)) return skip('path data has a number too large to draw');
      return tag('path', { d, ...look });
    }
    default:
      return skip(`unknown shape type "${String(shape.type)}"`);
  }
}

/**
 * A `nav` node: the site's navigation, labelled for assistive technology (`properties.label`, default
 * `ctx.navLabel` or "Main", so it is told apart from the header's "Site" navigation).
 */
function renderNav(node: Node, common: Record<string, string | undefined>, ctx: NodeContext): string {
  if (ctx.navs) ctx.navs.found = true;
  const links = navLinks(ctx, node.id);
  const label = isRecord(node.properties) ? str(node.properties.label) : undefined;
  const attributes = { ...common, 'aria-label': label || (ctx.navLabel ?? 'Main') };
  // Inside a link block its links would be links in a link, which browsers pull apart: they show as text.
  if (links.length > 0 && ctx.insideLink) {
    ctx.warn({ code: 'nested-link', message: 'A navigation inside a link block cannot have links of its own; they were rendered as text.', nodeId: node.id });
  }
  if (links.length > 0) return tag('nav', attributes, tag('ul', { class: 'pb-nav-list' }, navItems(links, ctx.insideLink === true)));
  ctx.warn({ code: 'invalid-node', message: 'The navigation has no links yet.', nodeId: node.id, site: true });
  return tag('nav', attributes);
}

/** Renders one node. `inner` is the already-rendered children (empty for leaf types). */
export function renderElement(node: Node, inner: string, ctx: NodeContext, rects: readonly ResolvedRect[] = []): string {
  const props = isRecord(node.properties) ? node.properties : {};
  const known = KNOWN_TYPES.has(node.type);
  const common = {
    'data-node-id': node.id,
    class: `pb-node pb-${known ? node.type : 'unknown'}`,
    'data-pb-in-view': ctx.inViewNodes?.has(node.id) ? '' : undefined,
    'data-pb-toggle': ctx.toggleNodes?.has(node.id) ? '' : undefined,
  };

  switch (node.type) {
    case 'root':
    case 'frame':
    case 'container':
      return tag('div', common, inner);

    case 'section':
      return tag('section', common, inner);

    case 'component':
      // `inner` is the component's own rendering, done by the caller (see render.ts).
      return tag('div', { ...common, 'data-component': str(props.component) }, inner);

    case 'interactive': {
      const kind = str(props.kind) ?? '';
      if (kind === 'link') {
        const hrefProp = props.href;
        const href = hrefProp === undefined || hrefProp === '' ? null : siteUrl(hrefProp, ctx);
        if (hrefProp !== undefined && hrefProp !== '' && href === null) {
          ctx.warn({ code: 'invalid-url', message: 'Link block uses a disallowed scheme and was dropped.', nodeId: node.id });
        }
        if (href === null || ctx.insideLink) {
          if (ctx.insideLink) ctx.warn({ code: 'nested-link', message: 'A link block inside another link cannot be a link itself; it was rendered as a plain container.', nodeId: node.id });
          return tag('div', { ...common, 'data-interactive': kind }, inner);
        }
        const newTab = props.newTab === true || props.target === '_blank';
        return tag('a', {
          ...common,
          'data-interactive': kind,
          href,
          'aria-label': str(props.label) || undefined,
          target: newTab ? '_blank' : undefined,
          rel: newTab ? 'noopener noreferrer' : undefined,
        }, inner);
      }
      if (kind === 'disclosure') {
        const summary = str(props.summary) ?? '';
        return tag('details', { ...common, 'data-interactive': kind, open: props.open === true ? '' : undefined },
          tag('summary', { class: 'pb-summary' }, escapeHtml(summary === '' ? 'Details' : summary)) + inner);
      }
      ctx.warn({ code: 'invalid-node', message: `Interactive kind "${kind}" is not supported (use ${INTERACTIVE_KINDS.join(' or ')}); rendered as a plain container.`, nodeId: node.id });
      return tag('div', { ...common, 'data-interactive': kind }, inner);
    }

    case 'text':
      return tag('p', common, multiline(str(props.text) ?? ''));

    case 'heading': {
      const requested = props.level;
      const level =
        typeof requested === 'number' && Number.isInteger(requested) && requested >= 1 && requested <= 6 ? requested : 2;
      return tag(`h${level}`, common, escapeHtml(str(props.text) ?? ''));
    }

    case 'image': {
      // A decorative image is skipped by screen readers whatever its alt says.
      const decorative = props.decorative === true;
      const alt = decorative ? '' : (str(props.alt) ?? '');
      const picture = imageSource(node, props, ctx);
      if (picture === undefined) return tag('div', { ...common, 'data-empty': '', role: 'img', 'aria-label': alt });
      if (!decorative && alt.trim() === '') ctx.warn({ code: 'missing-alt', message: 'Image has no alt text; describe it, or mark it decorative.', nodeId: node.id });
      const sizes = picture.srcset !== undefined || picture.sources.length > 0 ? imageSizes(rects) : undefined;
      return pictureHtml(picture, { ...common, alt }, sizes);
    }

    case 'button': {
      const label = escapeHtml(str(props.label) ?? str(props.text) ?? '');
      const hrefProp = props.href;
      const href = hrefProp === undefined || hrefProp === '' ? null : siteUrl(hrefProp, ctx);
      if (hrefProp !== undefined && hrefProp !== '' && href === null) {
        ctx.warn({ code: 'invalid-url', message: 'Button link uses a disallowed scheme and was dropped.', nodeId: node.id });
      }
      if (href !== null && ctx.insideLink) {
        ctx.warn({ code: 'nested-link', message: 'A button inside a link block cannot have a link of its own; its link was dropped.', nodeId: node.id });
        return tag('span', common, label);
      }
      // Inside a link block a <button> would be interactive content inside <a>, which is invalid too.
      if (href === null) return ctx.insideLink ? tag('span', common, label) : tag('button', { ...common, type: 'button' }, label);
      return tag('a', { ...common, href }, label);
    }

    case 'vector': {
      const viewBox = str(props.viewBox)?.trim();
      const shapes = Array.isArray(props.shapes) ? (props.shapes as unknown[]) : [];
      const svg = {
        ...common,
        viewBox: viewBox !== undefined && isViewBox(viewBox) ? viewBox : '0 0 100 100',
        role: 'img',
        'aria-label': str(props.label),
      };
      return tag('svg', svg, shapes.map((shape) => shapeElement(shape, node, ctx)).join(''));
    }

    case 'model3d':
      return renderScene(node, ctx, rects, common);

    case 'nav':
      return renderNav(node, common, ctx);

    case 'locked':
      // Only the public name: the encrypted content stays out of the page until a runtime can open it.
      return tag('div', { ...common, role: 'group', 'aria-label': str(props.label), 'data-nosnippet': '' });

    default:
      ctx.warn({ code: 'unknown-node-type', message: `Unknown node type "${String(node.type)}"; rendered as a plain container.`, nodeId: node.id });
      return tag('div', common, inner);
  }
}
