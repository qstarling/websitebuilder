/**
 * Runtime validation built from the generated, embedded schemas. No filesystem
 * access, so this works in Node and in the browser.
 */

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { allSchemas } from './generated/schemas.js';
import { SCHEMA_REGISTRY, type SchemaName } from './registry.js';

// ajv and ajv-formats are CommonJS with a `default` export; depending on the
// bundler/runtime the default import is either the function or the module.
const AjvClass = ((Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv) as typeof Ajv;
const applyFormats = ((addFormats as unknown as { default?: typeof addFormats }).default ??
  addFormats) as typeof addFormats;

/** CSS color: hex, rgb()/rgba()/hsl()/hsla(), or a bare name such as `transparent`. */
const COLOR_PATTERNS: readonly RegExp[] = [
  /^#[0-9a-fA-F]{3,8}$/,
  /^(?:rgb|rgba|hsl|hsla)\(.+\)$/i,
  /^[a-zA-Z]+$/,
];

export function isCssColor(value: string): boolean {
  return COLOR_PATTERNS.some((pattern) => pattern.test(value));
}

export type ValidationError = ErrorObject;

/** Validates JSON documents against the registered schemas. */
export class SchemaValidator {
  private readonly ajv: Ajv;
  private readonly ids = new Map<SchemaName, string>();

  constructor() {
    this.ajv = new AjvClass({ allErrors: true, strict: false });
    applyFormats(this.ajv);
    this.ajv.addFormat('color', { type: 'string', validate: isCssColor });

    // Schemas reference each other by `$id`, so register all of them up front.
    for (const schema of allSchemas) {
      this.ajv.addSchema(schema);
    }
    for (const entry of SCHEMA_REGISTRY) {
      this.ids.set(entry.name, entry.file);
    }
  }

  private compiled(schemaName: SchemaName, def?: string): ValidateFunction {
    const id = this.ids.get(schemaName);
    if (!id) {
      throw new Error(`Schema "${schemaName}" not found. Available schemas: ${this.getSchemas().join(', ')}`);
    }
    const ref = def ? `${id}#/$defs/${def}` : id;
    const validate = this.ajv.getSchema(ref);
    if (!validate) {
      throw new Error(def ? `Definition "${def}" not found in schema "${schemaName}".` : `Schema "${schemaName}" failed to compile.`);
    }
    return validate;
  }

  /** Validate a document against a schema. */
  validate(document: unknown, schemaName: SchemaName): boolean {
    return this.compiled(schemaName)(document) as boolean;
  }

  /** Validate a document against one `$defs` entry of a schema, e.g. `Page`. */
  validateDef(document: unknown, schemaName: SchemaName, def: string): boolean {
    return this.compiled(schemaName, def)(document) as boolean;
  }

  /** Validate and return the errors (empty array if valid). */
  validateAndGetErrors(document: unknown, schemaName: SchemaName, def?: string): ValidationError[] {
    const validate = this.compiled(schemaName, def);
    validate(document);
    return validate.errors ? [...validate.errors] : [];
  }

  /** A reusable validation function for a schema. */
  getValidator(schemaName: SchemaName): (document: unknown) => boolean {
    const validate = this.compiled(schemaName);
    return (document: unknown) => validate(document) as boolean;
  }

  hasSchema(schemaName: string): schemaName is SchemaName {
    return this.ids.has(schemaName as SchemaName);
  }

  getSchemas(): SchemaName[] {
    return [...this.ids.keys()];
  }
}

/** Create a validator with all schemas registered. */
export function createValidator(): SchemaValidator {
  return new SchemaValidator();
}
