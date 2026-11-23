/**
 * Edits to the document's theme tokens as pure document transforms, for the Theme panel
 * (`ThemeEditor.tsx`). Which groups and keys exist comes from the theme tokens schema, so a token
 * added there shows up here; a value is checked against the schema (when committed) and against
 * the renderer's own rules (here), so nothing is saved that the renderer would skip.
 *
 * Node styles refer to tokens by name (`color: "primary"`), so the Style panel offers whatever the
 * theme holds and an edited value shows wherever it is used, on the canvas and in published pages.
 */

import { getDefaultTokens, type Node, type SiteDocument, type ThemeTokens } from '@portfolio-blog/document';
import { tokenCategoryFor, tokenValueProblem, type TokenCategory } from '@portfolio-blog/renderer';
import { isCssColor, themeTokensSchema } from '@portfolio-blog/schema-ts';
import { cssName } from './style-editing';

export type ThemeGroupId = 'colors' | 'spacing' | 'fontFamily' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'radii' | 'shadows';

export interface ThemeGroup {
  id: ThemeGroupId;
  label: string;
  /** The renderer's name for the group, which is also the Style panel's. */
  category: TokenCategory;
  /** How a value is edited: a color, a number (pixels when `unit` is `px`), or CSS text. */
  kind: 'color' | 'number' | 'text';
  unit?: 'px';
  /** For a number field: its step and a sensible range. The schema only asks for at least 0. */
  step?: number;
  max?: number;
  /** One line under the group's heading. */
  hint: string;
  /** Where the group lives in `tokens`. */
  path: readonly ['colors' | 'spacing' | 'radii' | 'shadows'] | readonly ['typography', 'fontFamily' | 'fontSize' | 'fontWeight' | 'lineHeight'];
}

/** Every token group, in the order the panel shows them. */
export const THEME_GROUPS: readonly ThemeGroup[] = [
  { id: 'colors', label: 'Colors', category: 'color', kind: 'color', path: ['colors'], hint: 'Text color, backgrounds and borders choose from these.' },
  { id: 'fontFamily', label: 'Fonts', category: 'fontFamily', kind: 'text', path: ['typography', 'fontFamily'], hint: 'Font stacks, like Inter, system-ui, sans-serif.' },
  { id: 'fontSize', label: 'Font sizes', category: 'fontSize', kind: 'number', unit: 'px', step: 1, max: 200, path: ['typography', 'fontSize'], hint: 'In pixels. The page text uses md.' },
  { id: 'fontWeight', label: 'Font weights', category: 'fontWeight', kind: 'number', step: 100, max: 1000, path: ['typography', 'fontWeight'], hint: 'From 100 (thin) to 900 (black); 400 is regular.' },
  { id: 'lineHeight', label: 'Line heights', category: 'lineHeight', kind: 'number', step: 0.05, max: 4, path: ['typography', 'lineHeight'], hint: 'A multiple of the font size. The page text uses normal.' },
  { id: 'spacing', label: 'Spacing', category: 'spacing', kind: 'number', unit: 'px', step: 1, max: 400, path: ['spacing'], hint: 'In pixels, for margin, padding and gaps.' },
  { id: 'radii', label: 'Corner radius', category: 'radius', kind: 'number', unit: 'px', step: 1, max: 9999, path: ['radii'], hint: 'In pixels, for rounded corners. Use full for pills and circles.' },
  { id: 'shadows', label: 'Shadows', category: 'shadow', kind: 'text', path: ['shadows'], hint: 'CSS box shadows, like 0 4px 12px rgba(0, 0, 0, 0.12).' },
];

export function themeGroup(id: ThemeGroupId): ThemeGroup {
  return THEME_GROUPS.find((group) => group.id === id)!;
}

// =============================================================================
// What the schema says
// =============================================================================

interface ObjectSchema {
  required?: string[];
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
  $ref?: string;
}

const schemaDefs = (themeTokensSchema as { $defs: Record<string, ObjectSchema> }).$defs;
const schemaProperties = (themeTokensSchema as { properties: Record<string, ObjectSchema> }).properties;

/** The schema of a group, following the one `$ref` each step of its path has. */
function groupSchema(group: ThemeGroup): ObjectSchema {
  const deref = (schema: ObjectSchema | undefined): ObjectSchema =>
    schema?.$ref ? schemaDefs[schema.$ref.replace('#/$defs/', '')] ?? {} : schema ?? {};
  let schema = deref(schemaProperties[group.path[0]]);
  if (group.path[1] !== undefined) schema = deref(schema.properties?.[group.path[1]] as ObjectSchema | undefined);
  return schema;
}

/** The keys the schema names for a group, in its order, and which of them must be set. */
export function schemaKeys(id: ThemeGroupId): { keys: string[]; required: Set<string> } {
  const schema = groupSchema(themeGroup(id));
  return { keys: Object.keys(schema.properties ?? {}), required: new Set(schema.required ?? []) };
}

/** Whether a group may hold tokens the schema does not name (custom colors). */
export function allowsCustomTokens(id: ThemeGroupId): boolean {
  return groupSchema(themeGroup(id)).additionalProperties !== false;
}

/** Whether the document may leave a whole group out (radii and shadows, added in version 6). */
export function isOptionalGroup(id: ThemeGroupId): boolean {
  const group = themeGroup(id);
  return group.path.length === 1 && !((themeTokensSchema as { required?: string[] }).required ?? []).includes(group.path[0]);
}

// =============================================================================
// Reading
// =============================================================================

export type TokenValue = string | number;

/** The group's tokens as stored, or undefined when the document has none (an optional group). */
export function groupValues(tokens: ThemeTokens, id: ThemeGroupId): Record<string, TokenValue> | undefined {
  const group = themeGroup(id);
  const top = (tokens as unknown as Record<string, unknown>)[group.path[0]];
  const source = group.path[1] === undefined ? top : (top as Record<string, unknown> | undefined)?.[group.path[1]];
  return typeof source === 'object' && source !== null ? (source as Record<string, TokenValue>) : undefined;
}

export interface TokenRow {
  key: string;
  value: TokenValue | undefined;
  /** The schema requires it, so it cannot be removed. */
  required: boolean;
  /** Not named by the schema: a custom color the person added. */
  custom: boolean;
}

/** Every token of a group: the schema's keys first (set or not), then custom ones in stored order. */
export function tokenRows(tokens: ThemeTokens, id: ThemeGroupId): TokenRow[] {
  const values = groupValues(tokens, id) ?? {};
  const { keys, required } = schemaKeys(id);
  const named = keys.map((key) => ({ key, value: values[key], required: required.has(key), custom: false }));
  const custom = Object.keys(values)
    .filter((key) => !keys.includes(key) && values[key] !== undefined)
    .map((key) => ({ key, value: values[key], required: false, custom: true }));
  return [...named, ...custom];
}

/** How many elements' styles name token `key` of the group, at any breakpoint. */
export function tokenUsage(doc: SiteDocument, id: ThemeGroupId, key: string): number {
  const category = themeGroup(id).category;
  const names = new Set([key, cssName(key)]);
  const uses = (style: Record<string, unknown> | undefined) =>
    Object.entries(style ?? {}).some(([property, value]) => {
      if (typeof value !== 'string' || tokenCategoryFor(cssName(property)) !== category) return false;
      // Spacing and radius shorthands name a token per side.
      return value.trim().split(/\s+/).some((part) => names.has(part));
    });
  const usesToken = (node: Node) => uses(node.style) || (node.responsiveStyle ?? []).some((entry) => uses(entry.style));
  return Object.values(doc.nodes).filter(usesToken).length;
}

// =============================================================================
// Checking a value
// =============================================================================

export type ParsedToken = { ok: true; value: TokenValue } | { ok: false; message: string };

/**
 * What text typed for a token is stored as, or why it cannot be: numbers for number groups,
 * a CSS color for colors, and for every group a value the renderer would write.
 */
export function parseTokenInput(id: ThemeGroupId, key: string, input: string): ParsedToken {
  const group = themeGroup(id);
  const text = input.trim();
  let value: TokenValue;
  if (group.kind === 'number') {
    const number = Number(text);
    if (text === '' || !Number.isFinite(number)) return { ok: false, message: 'Not saved: enter a number.' };
    if (number < 0) return { ok: false, message: 'Not saved: enter a number of at least 0.' };
    value = number;
  } else {
    if (text === '') return { ok: false, message: 'Not saved: enter a value.' };
    if (group.kind === 'color' && !isCssColor(text)) {
      return { ok: false, message: 'Not saved: enter a CSS color, like #3366ff, rgb(51 102 255) or transparent.' };
    }
    value = text;
  }
  const problem = tokenValueProblem(group.category, key, value);
  return problem ? { ok: false, message: `Not saved: ${problem}.` } : { ok: true, value };
}

/**
 * Why `name` cannot be a new custom color, or null when it can. Two names that differ only in
 * case style (`brandBlue`, `brand-blue`) would become the same CSS variable, so they clash.
 */
export function customNameProblem(tokens: ThemeTokens, id: ThemeGroupId, name: string): string | null {
  const key = name.trim();
  if (key === '') return 'Enter a name, like brandBlue.';
  if (!/^[a-z][a-zA-Z0-9]*(?:-[a-z0-9]+)*$/.test(key)) return 'Use letters and digits, starting with a lowercase letter, like brandBlue.';
  const taken = [...schemaKeys(id).keys, ...Object.keys(groupValues(tokens, id) ?? {})];
  const clash = taken.find((existing) => cssName(existing) === cssName(key));
  return clash === undefined ? null : `There is already a color called ${clash}.`;
}

// =============================================================================
// Changing tokens
// =============================================================================

/** `tokens` with the group replaced by `values` (or left out, for `undefined`). */
function withGroup(tokens: ThemeTokens, id: ThemeGroupId, values: Record<string, TokenValue> | undefined): ThemeTokens {
  const group = themeGroup(id);
  if (group.path[1] === undefined) {
    const next = { ...tokens } as unknown as Record<string, unknown>;
    if (values === undefined) delete next[group.path[0]];
    else next[group.path[0]] = values;
    return next as unknown as ThemeTokens;
  }
  return { ...tokens, typography: { ...tokens.typography, [group.path[1]]: values } } as ThemeTokens;
}

function withTokens(doc: SiteDocument, tokens: ThemeTokens): SiteDocument {
  return { ...doc, tokens };
}

/** Sets token `key` of a group to `value`, keeping its place among the others. */
export function setToken(doc: SiteDocument, id: ThemeGroupId, key: string, value: TokenValue): SiteDocument {
  return withTokens(doc, withGroup(doc.tokens, id, { ...(groupValues(doc.tokens, id) ?? {}), [key]: value }));
}

/** Removes token `key` from a group. The caller checks that it is neither required nor in use. */
export function removeToken(doc: SiteDocument, id: ThemeGroupId, key: string): SiteDocument {
  const { [key]: _removed, ...rest } = groupValues(doc.tokens, id) ?? {};
  return withTokens(doc, withGroup(doc.tokens, id, rest));
}

/** The defaults a new document gets for a group. */
export function defaultGroup(id: ThemeGroupId): Record<string, TokenValue> {
  return { ...(groupValues(getDefaultTokens(), id) ?? {}) };
}

/** Adds an optional group the document does not have yet, with the default values. */
export function addGroup(doc: SiteDocument, id: ThemeGroupId): SiteDocument {
  if (groupValues(doc.tokens, id) !== undefined) return doc;
  return withTokens(doc, withGroup(doc.tokens, id, defaultGroup(id)));
}

/**
 * Puts the group's default tokens back to their default values. Other tokens are kept (custom
 * colors, and optional ones the defaults do not set), since elements may be using them.
 */
export function resetGroup(doc: SiteDocument, id: ThemeGroupId): SiteDocument {
  return withTokens(doc, withGroup(doc.tokens, id, { ...(groupValues(doc.tokens, id) ?? {}), ...defaultGroup(id) }));
}

/** Whether the group's default tokens all have their default values. */
export function isDefaultGroup(tokens: ThemeTokens, id: ThemeGroupId): boolean {
  const values = groupValues(tokens, id) ?? {};
  return Object.entries(defaultGroup(id)).every(([key, value]) => values[key] === value);
}

// =============================================================================
// Previews in the panel
// =============================================================================

/** A `#rrggbb` color for the native color picker, when the value can be shown as one. */
export function pickerColor(value: TokenValue | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(value)) return `#${[...value.slice(1)].map((c) => c + c).join('')}`.toLowerCase();
  return undefined;
}
