/**
 * Edits to a node's style as pure document transforms, per breakpoint like its layout.
 *
 * A node's `style` applies at every width, and each `responsiveStyle` entry from its breakpoint up.
 * Reading a property at a preview width walks those layers the way the renderer's cascade does.
 * An edit lands where the Layout panel's would: at the breakpoint in effect at the preview width,
 * except that a property not set anywhere yet (or any edit at the narrowest breakpoint) goes into
 * `style`, so it applies at every width. "All sizes" writes `style` and drops the overrides.
 *
 * Keys may be camelCase (`fontSize`) or CSS names (`font-size`): the renderer accepts both, so
 * both are read, an existing key keeps its spelling, and new keys are camelCase.
 */

import type { Node, SiteDocument } from '@portfolio-blog/document';
import { activeBreakpoint, breakpointList, type Breakpoint } from './layout-editing';

export type StyleValue = string | number;
export type StyleMap = Record<string, StyleValue>;
type StyleOverride = NonNullable<Node['responsiveStyle']>[number];

/** Where a value is set: `null` for the node's `style` (every width), otherwise a breakpoint name. */
export type StyleLayer = string | null;

export interface StyleReading {
  value: StyleValue;
  from: StyleLayer;
}

export function cssName(key: string): string {
  return key.trim().replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

function camelName(property: string): string {
  return property.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

/** The style layers that apply at `width`, in cascade order: `style`, then overrides narrowest first. */
export function layersAt(node: Node, width: number, breakpoints: Breakpoint[] = breakpointList()): { from: StyleLayer; style: StyleMap }[] {
  const layers: { from: StyleLayer; style: StyleMap; minWidth: number }[] = [];
  if (node.style) layers.push({ from: null, style: node.style, minWidth: -1 });
  for (const entry of node.responsiveStyle ?? []) {
    const minWidth = breakpoints.find((b) => b.name === entry.breakpoint)?.minWidth;
    if (minWidth !== undefined && minWidth <= width) layers.push({ from: entry.breakpoint, style: entry.style, minWidth });
  }
  // Stable, so of two entries at one breakpoint the later still wins, as in the renderer.
  return layers.sort((a, b) => a.minWidth - b.minWidth).map(({ from, style }) => ({ from, style }));
}

/** The value of `property` in effect at `width`, and the layer it comes from. */
export function styleAt(node: Node, property: string, width: number, breakpoints?: Breakpoint[]): StyleReading | undefined {
  let found: StyleReading | undefined;
  for (const layer of layersAt(node, width, breakpoints)) {
    for (const [key, value] of Object.entries(layer.style)) {
      if (cssName(key) === property) found = { value, from: layer.from };
    }
  }
  return found;
}

export type Side = 'top' | 'right' | 'bottom' | 'left';
export const SIDES: readonly Side[] = ['top', 'right', 'bottom', 'left'];

/** Splits a `margin`/`padding` shorthand into its four sides, by the CSS rules for one to four values. */
export function splitBox(value: StyleValue): Record<Side, StyleValue> | null {
  if (typeof value === 'number') return { top: value, right: value, bottom: value, left: value };
  const parts = value.trim().split(/\s+/).filter(Boolean);
  const [a, b = a, c = a, d = b] = parts;
  if (parts.length < 1 || parts.length > 4 || a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return { top: a, right: b, bottom: c, left: d };
}

/** Each side of a `margin` or `padding` box at `width`, from the shorthand and longhands alike. */
export function boxAt(node: Node, box: 'margin' | 'padding', width: number, breakpoints?: Breakpoint[]): Partial<Record<Side, StyleReading>> {
  const sides: Partial<Record<Side, StyleReading>> = {};
  for (const layer of layersAt(node, width, breakpoints)) {
    for (const [key, value] of Object.entries(layer.style)) {
      const name = cssName(key);
      if (name === box) {
        const split = splitBox(value);
        if (split) for (const side of SIDES) sides[side] = { value: split[side], from: layer.from };
      } else if (name.startsWith(`${box}-`)) {
        const side = name.slice(box.length + 1) as Side;
        if (SIDES.includes(side)) sides[side] = { value, from: layer.from };
      }
    }
  }
  return sides;
}

/** Whether any layer of the node sets one of `properties`, at any width. */
function setAnywhere(node: Node, properties: readonly string[]): boolean {
  const maps = [node.style ?? {}, ...(node.responsiveStyle ?? []).map((entry) => entry.style)];
  return maps.some((style) => Object.keys(style).some((key) => properties.includes(cssName(key))));
}

/** The properties an edit of `property` is about: a box shorthand covers its sides. */
function family(property: string): string[] {
  return property === 'margin' || property === 'padding' ? [property, ...SIDES.map((side) => `${property}-${side}`)] : [property];
}

export interface StyleTarget {
  /** Every width: write `style` and drop the property from every override. */
  allSizes?: boolean;
  breakpoints?: Breakpoint[];
}

/** The layer an edit of `property` made at `width` is saved to. */
export function targetLayer(node: Node, property: string, width: number, options: StyleTarget = {}): StyleLayer {
  const breakpoints = options.breakpoints ?? breakpointList();
  const active = activeBreakpoint(width, breakpoints);
  if (options.allSizes || active.minWidth <= (breakpoints[0]?.minWidth ?? 0)) return null;
  // A side counts as set when its box shorthand is.
  const box = property.match(/^(margin|padding)-(?:top|right|bottom|left)$/)?.[1];
  return setAnywhere(node, box ? [property, box] : family(property)) ? active.name : null;
}

/**
 * `style` with `property` set to `value` (or removed, for `undefined`), keeping the key's spelling.
 * The key moves to the end, so it wins over anything else in the map (a shorthand after a longhand).
 * Setting a box shorthand removes that box's longhands, since it replaces them.
 */
function withProperty(style: StyleMap, property: string, value: StyleValue | undefined): StyleMap {
  const remove = property === 'margin' || property === 'padding' ? family(property) : [property];
  let spelling: string | undefined;
  const next: StyleMap = {};
  for (const [key, existing] of Object.entries(style)) {
    const name = cssName(key);
    if (name === property) spelling ??= key;
    if (!remove.includes(name)) next[key] = existing;
  }
  if (value !== undefined) next[spelling ?? camelName(property)] = value;
  return next;
}

function withoutFamily(style: StyleMap, property: string): StyleMap {
  const remove = family(property);
  return Object.fromEntries(Object.entries(style).filter(([key]) => !remove.includes(cssName(key))));
}

/** A node with `style` and `responsiveStyle` dropped when they end up empty. */
function tidy(node: Node, style: StyleMap, overrides: StyleOverride[]): Node {
  const { style: _style, responsiveStyle: _responsive, ...rest } = node;
  const kept = overrides.filter((entry) => Object.keys(entry.style).length > 0);
  return {
    ...rest,
    ...(Object.keys(style).length > 0 ? { style } : {}),
    ...(kept.length > 0 ? { responsiveStyle: kept } : {}),
  };
}

/**
 * Sets (or with `undefined`, removes) a style property of node `id` as edited at preview width
 * `width`. See the file comment for which layer it lands in.
 */
export function setStyle(doc: SiteDocument, id: string, property: string, value: StyleValue | undefined, width: number, options: StyleTarget = {}): SiteDocument {
  const node = doc.nodes[id];
  if (!node) return doc;
  const name = cssName(property);
  const layer = targetLayer(node, name, width, options);
  let style: StyleMap = node.style ?? {};
  let overrides: StyleOverride[] = node.responsiveStyle ?? [];
  if (layer === null) {
    style = withProperty(style, name, value);
    // A base edit leaves the wider breakpoints as they were, unless it is for every size.
    if (options.allSizes) overrides = overrides.map((entry) => ({ ...entry, style: withoutFamily(entry.style, name) }));
  } else if (overrides.some((entry) => entry.breakpoint === layer)) {
    overrides = overrides.map((entry) => (entry.breakpoint === layer ? { ...entry, style: withProperty(entry.style, name, value) } : entry));
  } else if (value !== undefined) {
    overrides = [...overrides, { breakpoint: layer, style: withProperty({}, name, value) }];
  }
  return { ...doc, nodes: { ...doc.nodes, [id]: tidy(node, style, overrides) } };
}

/**
 * The style properties in effect at `width` other than `known` ones (and their box sides), in the
 * order they were written: what the panel lists under "Other properties".
 */
export function otherProperties(node: Node, width: number, known: ReadonlySet<string>, breakpoints?: Breakpoint[]): { property: string; reading: StyleReading }[] {
  const found = new Map<string, StyleReading>();
  for (const layer of layersAt(node, width, breakpoints)) {
    for (const [key, value] of Object.entries(layer.style)) {
      const name = cssName(key);
      const box = name.match(/^(margin|padding)-(top|right|bottom|left)$/)?.[1];
      if (known.has(name) || (box !== undefined && known.has(box))) continue;
      found.delete(name);
      found.set(name, { value, from: layer.from });
    }
  }
  return [...found].map(([property, reading]) => ({ property, reading }));
}

/**
 * What a typed value is stored as: a plain number is pixels (or a unitless number for properties
 * like `font-weight`) and stays a number; anything else is kept as text. Empty means "remove".
 */
export function parseStyleInput(input: string): StyleValue | undefined {
  const text = input.trim();
  if (text === '') return undefined;
  return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

/** A CSS property name a person might type: `font-size` or `fontSize`. */
export function isPropertyName(input: string): boolean {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(cssName(input));
}

// =============================================================================
// Theme tokens as choices
// =============================================================================

export type TokenGroup = 'color' | 'spacing' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'fontFamily';

export interface TokenChoice {
  name: string;
  /** The token's value, to show beside its name. */
  value: string;
}

/** The theme's tokens of one kind, in the order the theme lists them. */
export function tokenChoices(tokens: SiteDocument['tokens'], group: TokenGroup): TokenChoice[] {
  const source: Record<string, unknown> | undefined =
    group === 'color' ? tokens.colors
      : group === 'spacing' ? tokens.spacing
        : tokens.typography?.[group];
  const unit = group === 'spacing' || group === 'fontSize' ? 'px' : '';
  return Object.entries(source ?? {})
    .filter((entry): entry is [string, string | number] => typeof entry[1] === 'string' || typeof entry[1] === 'number')
    .map(([name, value]) => ({ name, value: typeof value === 'number' ? `${value}${unit}` : value }));
}

/** The CSS value a token resolves to, for previewing a color swatch; the value itself otherwise. */
export function colorPreview(tokens: SiteDocument['tokens'], value: StyleValue | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const token = tokens.colors[value];
  const color = typeof token === 'string' ? token : value;
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : /^#[0-9a-f]{3}$/i.test(color) ? `#${[...color.slice(1)].map((c) => c + c).join('')}`.toLowerCase() : undefined;
}
