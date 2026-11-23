/**
 * The one place that lists the JSON schemas in `website/schema/`.
 *
 * Pure data, no Node APIs, so it is safe to import from browser code. The
 * generator, the embedded schema module and the runtime validators all read
 * from this list instead of keeping their own copies.
 */

export interface SchemaEntry {
  /** Name used to look the schema up at runtime (and as the generated type name). */
  readonly name: SchemaName;
  /** File name inside `website/schema/`. Must equal the schema's `$id`. */
  readonly file: string;
  readonly description: string;
}

export type SchemaName = 'SiteDocument' | 'ThemeTokens' | 'ContentIndex';

export const SCHEMA_REGISTRY: readonly SchemaEntry[] = [
  {
    name: 'SiteDocument',
    file: 'site-document.schema.json',
    description:
      'The normalized, flat-map document model used across all toolchains. This is the single source of truth for state.',
  },
  {
    name: 'ThemeTokens',
    file: 'theme-tokens.schema.json',
    description: 'Design tokens referencing color, spacing, and other styling values.',
  },
  {
    name: 'ContentIndex',
    file: 'content.schema.json',
    description: 'Blog posts and projects, stored in the document, with optional listing pages.',
  },
];

/**
 * The schema compiled to TypeScript. It references the others via `$ref`, so
 * compiling it alone emits every type exactly once.
 */
export const ENTRY_SCHEMA: SchemaName = 'SiteDocument';
