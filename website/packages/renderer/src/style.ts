/**
 * A node's style per breakpoint: `style` at every width, then each `responsiveStyle` entry from its
 * breakpoint up (mobile-first, like `layout`). Each entry only adds declarations; the cascade lets a
 * wider entry override a narrower one property by property, so nothing is merged here.
 */

import type { Node, ThemeTokens } from '@portfolio-blog/schema-ts';
import { buildTokenIndex, resolveDeclaration, tokenDeclaration, type TokenCategory, type TokenIndex } from './css.js';
import type { RenderWarning } from './types.js';

export interface ResolvedStyle {
  /** Minimum width in px from which the declarations apply (0 = always). */
  minWidth: number;
  declarations: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function declarationsOf(style: Record<string, unknown>, tokens: TokenIndex, nodeId: string, warn: (warning: RenderWarning) => void): string[] {
  const out: string[] = [];
  for (const [property, value] of Object.entries(style)) {
    const result = resolveDeclaration(property, value, tokens);
    if (result.ok) out.push(result.css);
    else warn({ code: 'invalid-style', message: `Style skipped: ${result.reason}.`, nodeId });
  }
  return out;
}

/**
 * The node's declarations grouped by the width they start at, narrowest first. The base `style`
 * comes first at width 0, followed by any entry for the narrowest breakpoint. Entries for an unknown
 * breakpoint, and values the renderer cannot place safely, are skipped with a warning.
 */
export function resolveStyles(
  node: Pick<Node, 'id' | 'style' | 'responsiveStyle'>,
  breakpoints: ReadonlyMap<string, number>,
  tokens: TokenIndex,
  warn: (warning: RenderWarning) => void,
): ResolvedStyle[] {
  const byWidth = new Map<number, string[]>();
  const add = (minWidth: number, declarations: string[]) => {
    if (declarations.length === 0) return;
    const existing = byWidth.get(minWidth);
    if (existing) existing.push(...declarations);
    else byWidth.set(minWidth, declarations);
  };

  if (isRecord(node.style)) add(0, declarationsOf(node.style, tokens, node.id, warn));

  const overrides: unknown = node.responsiveStyle;
  if (overrides !== undefined) {
    if (!Array.isArray(overrides)) {
      warn({ code: 'invalid-style', message: 'responsiveStyle must be an array of { breakpoint, style } entries.', nodeId: node.id });
    } else {
      const entries: { minWidth: number; style: Record<string, unknown> }[] = [];
      for (const entry of overrides as unknown[]) {
        if (!isRecord(entry) || !isRecord(entry.style)) {
          warn({ code: 'invalid-style', message: 'A responsiveStyle entry needs a breakpoint and a style object.', nodeId: node.id });
          continue;
        }
        const name = String(entry.breakpoint);
        const minWidth = breakpoints.get(name);
        if (minWidth === undefined) {
          warn({ code: 'unknown-breakpoint', message: `Unknown breakpoint "${name}"; its style was skipped.`, nodeId: node.id });
          continue;
        }
        entries.push({ minWidth, style: entry.style });
      }
      // Stable, so two entries for one breakpoint keep their order and the later one wins.
      entries.sort((a, b) => a.minWidth - b.minWidth);
      for (const entry of entries) add(entry.minWidth, declarationsOf(entry.style, tokens, node.id, warn));
    }
  }

  return [...byWidth.entries()].sort(([a], [b]) => a - b).map(([minWidth, declarations]) => ({ minWidth, declarations }));
}

/**
 * Why the renderer would skip `property: value` on a node, or null when it would write it. For
 * editors, so a value can be refused before it is saved rather than silently dropped later.
 */
export function styleValueProblem(property: string, value: string | number, tokens: ThemeTokens | undefined): string | null {
  const result = resolveDeclaration(property, value, buildTokenIndex(tokens, () => {}));
  return result.ok ? null : result.reason;
}

/**
 * Why the renderer would skip the theme token `key` of `category` with `value`, or null when it
 * would write it as a custom property. For the theme editor, like {@link styleValueProblem}.
 */
export function tokenValueProblem(category: TokenCategory, key: string, value: unknown): string | null {
  const result = tokenDeclaration(category, key, value);
  return result.ok ? null : result.reason;
}
