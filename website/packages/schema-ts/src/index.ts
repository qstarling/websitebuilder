/**
 * @packageDocumentation
 * Types, embedded schemas and validators generated from the JSON schemas in
 * `website/schema/`. The JSON files are the single source of truth.
 *
 * The code generator itself is Node-only and lives at
 * `@portfolio-blog/schema-ts/generator`.
 */

export * from './generated/types.js';
export {
  SCHEMA_VERSION,
  allSchemas,
  siteDocumentSchema,
  themeTokensSchema,
  contentIndexSchema,
} from './generated/schemas.js';
export { SCHEMA_REGISTRY } from './registry.js';
export type { SchemaEntry, SchemaName } from './registry.js';
export { SchemaValidator, createValidator, isCssColor } from './validators.js';
export type { ValidationError } from './validators.js';
