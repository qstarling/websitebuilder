/**
 * Design tokens -> CSS custom properties, and node styles -> safe CSS declarations.
 *
 * Node `style` values may be literals (`16`, `#fff`) or token names (`primary`,
 * `md`). Token names resolve to `var(--...)` according to the property they are
 * used on, so `color: primary` finds a color token and `padding: md` a spacing
 * token, `border-radius: md` a radius token and `box-shadow: md` a shadow token. Anything that could
 * escape the declaration is rejected, never repaired, and so is a value that means nothing for its
 * property (`opacity: red`; see css-values.ts).
 */

import type { ThemeTokens } from '@portfolio-blog/schema-ts';
import { cssValueProblem } from './css-values.js';
import type { RenderWarning } from './types.js';

export type TokenCategory =
  | 'color'
  | 'spacing'
  | 'fontSize'
  | 'fontWeight'
  | 'lineHeight'
  | 'fontFamily'
  | 'radius'
  | 'shadow';

/** Every token category, in the order the theme lists its groups. */
export const TOKEN_CATEGORIES: readonly TokenCategory[] = [
  'color',
  'spacing',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'radius',
  'shadow',
];

export interface TokenIndex {
  /** `--name: value` declarations for every valid token, ready for a rule body. */
  declarations: string[];
  /** Per category: token key (original and kebab-case) -> `var(--name)`. */
  refs: Record<TokenCategory, Map<string, string>>;
}

const VAR_PREFIX: Record<TokenCategory, string> = {
  color: '--color-',
  spacing: '--space-',
  fontSize: '--font-size-',
  fontWeight: '--font-weight-',
  lineHeight: '--line-height-',
  fontFamily: '--font-family-',
  radius: '--radius-',
  shadow: '--shadow-',
};

/** Categories whose numbers are pixels. */
const PIXEL_CATEGORIES = new Set<TokenCategory>(['spacing', 'fontSize', 'radius']);

/** Properties whose numeric values are plain numbers rather than pixels. */
const UNITLESS_PROPERTIES = new Set([
  'opacity',
  'z-index',
  'flex',
  'flex-grow',
  'flex-shrink',
  'order',
  'font-weight',
  'line-height',
  'zoom',
  'aspect-ratio',
  'scale',
]);

const COLOR_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'fill',
  'stroke',
  'caret-color',
  'text-decoration-color',
  'accent-color',
]);

const SPACING_PROPERTY =
  /^(?:(?:margin|padding)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|gap|row-gap|column-gap)$/;

const RADIUS_PROPERTY = /^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/;

const PROPERTY_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TOKEN_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOCKED_PROPERTIES = new Set(['behavior']);

// Letters and digits in any script (font names), whitespace, and the punctuation CSS values use.
// No `;{}<>@\!:` and no `/` followed by `*`, so a value cannot end its declaration or open a comment.
const SAFE_VALUE = /^[\p{L}\p{N}\s#%.,()'"+\-*/_]+$/u;
// Functions that load resources or run script. Documents reference assets through nodes, not CSS.
const BLOCKED_FUNCTION =
  /(?:^|[^a-z-])(?:-[a-z]+-)?(?:url|src|image-set|image|cross-fade|element|paint|expression)\s*\(/i;

export function toKebab(value: string): string {
  return value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

/** Formats a number for CSS: no exponents, at most three decimals. */
export function formatNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/**
 * Scans `value` the way a CSS tokenizer would: every string must close with the quote that opened
 * it, on the same line, and parentheses outside strings must balance. Counting quotes is not enough:
 * `"a'b"c'` has an even number of each, yet its last `'` opens a string that runs past the
 * declaration and swallows the rules after it.
 */
function isBalanced(value: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (const char of value) {
    if (quote !== null) {
      if (char === quote) quote = null;
      // A newline ends a CSS string as a bad-string token, which also breaks the declaration.
      else if (char === '\n' || char === '\r' || char === '\f') return false;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && --depth < 0) return false;
  }
  return quote === null && depth === 0;
}

/** True if `value` can be placed in a declaration without changing the structure of the stylesheet. */
export function isSafeCssValue(value: string): boolean {
  if (value.length === 0 || value.length > 500) return false;
  if (!SAFE_VALUE.test(value)) return false;
  if (value.includes('/*') || value.includes('*/')) return false;
  if (BLOCKED_FUNCTION.test(value)) return false;
  return isBalanced(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The custom property a token becomes, or why the renderer skips it: a name that is not letters,
 * digits and dashes once kebab-cased, or a value that is not a non-negative number or safe CSS.
 */
export function tokenDeclaration(
  category: TokenCategory,
  key: string,
  value: unknown,
): { ok: true; name: string; value: string } | { ok: false; reason: string } {
  const segment = toKebab(key);
  if (!TOKEN_SEGMENT.test(segment)) {
    return { ok: false, reason: 'a token name must be letters and digits, like brandBlue or brand-blue' };
  }
  let text: string | null = null;
  if (typeof value === 'string') text = value.trim();
  else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    text = PIXEL_CATEGORIES.has(category) ? `${formatNumber(value)}px` : formatNumber(value);
  }
  if (text === null) return { ok: false, reason: 'the value must be a number of at least 0' };
  if (!isSafeCssValue(text)) return { ok: false, reason: 'the value is not a safe CSS value' };
  return { ok: true, name: `${VAR_PREFIX[category]}${segment}`, value: text };
}

/** Builds the token variables and the lookup used to resolve token names in node styles. */
export function buildTokenIndex(
  tokens: ThemeTokens | undefined,
  warn: (warning: RenderWarning) => void,
): TokenIndex {
  const index: TokenIndex = {
    declarations: [],
    refs: {
      color: new Map(),
      spacing: new Map(),
      fontSize: new Map(),
      fontWeight: new Map(),
      lineHeight: new Map(),
      fontFamily: new Map(),
      radius: new Map(),
      shadow: new Map(),
    },
  };

  const add = (category: TokenCategory, key: string, value: unknown) => {
    const result = tokenDeclaration(category, key, value);
    if (!result.ok) {
      warn({ code: 'invalid-token', message: `Token ${category}.${key} is not a valid name/value and was skipped.` });
      return;
    }
    const ref = `var(${result.name})`;
    index.declarations.push(`${result.name}: ${result.value}`);
    index.refs[category].set(key, ref);
    index.refs[category].set(toKebab(key), ref);
  };

  for (const category of TOKEN_CATEGORIES) {
    const source = tokenGroup(tokens, category);
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) add(category, key, value);
  }
  return index;
}

/** The tokens of one category, as the document stores them, or undefined when the theme has none. */
export function tokenGroup(tokens: ThemeTokens | undefined, category: TokenCategory): Record<string, unknown> | undefined {
  const typography: Record<string, unknown> = isRecord(tokens?.typography) ? tokens.typography : {};
  const source: unknown =
    category === 'color' ? tokens?.colors
      : category === 'spacing' ? tokens?.spacing
        : category === 'radius' ? tokens?.radii
          : category === 'shadow' ? tokens?.shadows
            : typography[category];
  return isRecord(source) ? source : undefined;
}

export type DeclarationResult = { ok: true; css: string } | { ok: false; reason: string };

/** The token category a CSS property (kebab-case) takes its token names from, if any. */
export function tokenCategoryFor(property: string): TokenCategory | null {
  if (COLOR_PROPERTIES.has(property)) return 'color';
  if (SPACING_PROPERTY.test(property)) return 'spacing';
  if (RADIUS_PROPERTY.test(property)) return 'radius';
  switch (property) {
    case 'box-shadow':
      return 'shadow';
    case 'font-size':
      return 'fontSize';
    case 'font-weight':
      return 'fontWeight';
    case 'line-height':
      return 'lineHeight';
    case 'font-family':
      return 'fontFamily';
    default:
      return null;
  }
}

function resolveValue(property: string, value: string, tokens: TokenIndex): string {
  const category = tokenCategoryFor(property);
  if (!category) return value;
  if (category !== 'spacing' && category !== 'radius') return tokens.refs[category].get(value) ?? value;
  // Spacing and radius are often shorthands ("md lg"): resolve each part; bare numbers are pixels.
  return value
    .split(/\s+/)
    .map((part) => {
      const ref = tokens.refs[category].get(part);
      if (ref) return ref;
      return /^-?\d+(?:\.\d+)?$/.test(part) && Number(part) !== 0 ? `${part}px` : part;
    })
    .join(' ');
}

/** Turns one `style` entry into a declaration, or says why it was rejected. */
export function resolveDeclaration(rawProperty: string, rawValue: unknown, tokens: TokenIndex): DeclarationResult {
  const property = toKebab(rawProperty.trim());
  if (!PROPERTY_NAME.test(property) || BLOCKED_PROPERTIES.has(property)) {
    return { ok: false, reason: `property "${rawProperty}" is not allowed` };
  }

  let value: string;
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) return { ok: false, reason: `"${rawProperty}" must be a finite number` };
    value =
      UNITLESS_PROPERTIES.has(property) || rawValue === 0
        ? formatNumber(rawValue)
        : `${formatNumber(rawValue)}px`;
  } else if (typeof rawValue === 'string') {
    value = resolveValue(property, rawValue.trim(), tokens);
  } else {
    return { ok: false, reason: `"${rawProperty}" must be a string or number` };
  }

  if (!isSafeCssValue(value)) return { ok: false, reason: `value for "${rawProperty}" is not a safe CSS value` };
  const problem = cssValueProblem(property, value);
  if (problem !== null) return { ok: false, reason: problem };
  return { ok: true, css: `${property}: ${value}` };
}
