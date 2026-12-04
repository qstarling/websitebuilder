/**
 * @fileoverview Validation for SiteDocument data.
 *
 * There are no schemas defined in this file. Validation runs against the JSON
 * schemas in `website/schema/` (embedded by `@portfolio-blog/schema-ts`), so the
 * validator can never drift from the generated types.
 */

import { createValidator, type ValidationError } from '@portfolio-blog/schema-ts';

/** Shared validator with all schemas registered. */
export const validator = createValidator();

export type { ValidationError } from '@portfolio-blog/schema-ts';

/** Schema errors for a whole document (empty when it is valid). Nothing is logged. */
export const getSchemaErrors = (doc: unknown): ValidationError[] =>
  validator.validateAndGetErrors(doc, 'SiteDocument');

/** Schema errors for one node (empty when it is valid). Paths are relative to the node. */
export const getNodeSchemaErrors = (node: unknown): ValidationError[] =>
  validator.validateAndGetErrors(node, 'SiteDocument', 'Node');

/** Schema errors for one post or project (empty when it is valid). Paths are relative to the item. */
export const getContentItemSchemaErrors = (item: unknown): ValidationError[] =>
  validator.validateAndGetErrors(item, 'ContentIndex', 'ContentItem');

/** Schema errors for a collection's listing settings (empty when they are valid). */
export const getContentListingSchemaErrors = (listing: unknown): ValidationError[] =>
  validator.validateAndGetErrors(listing, 'ContentIndex', 'ContentListing');

/** Schema errors for a document's theme tokens (empty when they are valid). Paths are relative to `tokens`. */
export const getTokenSchemaErrors = (tokens: unknown): ValidationError[] =>
  validator.validateAndGetErrors(tokens, 'ThemeTokens');

/** Validate a whole document against the schema. Use `getSchemaErrors` to see why it failed. */
export const validateSchema = (doc: unknown): boolean => getSchemaErrors(doc).length === 0;

export const validateTokens = (tokens: unknown): boolean =>
  validator.validate(tokens, 'ThemeTokens');

export const validatePage = (page: unknown): boolean =>
  validator.validateDef(page, 'SiteDocument', 'Page');

export const validateNode = (node: unknown): boolean =>
  validator.validateDef(node, 'SiteDocument', 'Node');

export const validateVectorShape = (shape: unknown): boolean =>
  validator.validateDef(shape, 'SiteDocument', 'VectorShape');

export const validateTimeline = (timeline: unknown): boolean =>
  validator.validateDef(timeline, 'SiteDocument', 'Timeline');

export const validateScene = (scene: unknown): boolean =>
  validator.validateDef(scene, 'SiteDocument', 'Scene3D');

export const validateAsset = (asset: unknown): boolean =>
  validator.validateDef(asset, 'SiteDocument', 'AssetRef');
