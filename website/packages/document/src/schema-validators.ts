/**
 * @fileoverview Validation for SiteDocument data.
 *
 * There are no schemas defined in this file. Validation runs against the JSON
 * schemas in `website/schema/` (embedded by `@portfolio-blog/schema-ts`), so the
 * validator can never drift from the generated types.
 */

import { createValidator } from '@portfolio-blog/schema-ts';

/** Shared validator with all schemas registered. */
export const validator = createValidator();

/** Validate a whole document. Logs the validation errors when it is invalid. */
export const validateSchema = (doc: unknown): boolean => {
  const errors = validator.validateAndGetErrors(doc, 'SiteDocument');
  if (errors.length > 0) {
    console.warn('Validation errors:', JSON.stringify(errors, null, 2));
    return false;
  }
  return true;
};

export const validateTokens = (tokens: unknown): boolean =>
  validator.validate(tokens, 'ThemeTokens');

export const validatePage = (page: unknown): boolean =>
  validator.validateDef(page, 'SiteDocument', 'Page');

export const validateNode = (node: unknown): boolean =>
  validator.validateDef(node, 'SiteDocument', 'Node');

export const validateTimeline = (timeline: unknown): boolean =>
  validator.validateDef(timeline, 'SiteDocument', 'Timeline');

export const validateScene = (scene: unknown): boolean =>
  validator.validateDef(scene, 'SiteDocument', 'Scene3D');

export const validateAsset = (asset: unknown): boolean =>
  validator.validateDef(asset, 'SiteDocument', 'AssetRef');
