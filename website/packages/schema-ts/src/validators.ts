import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Registry of schema file paths and their AJV IDs
export interface SchemaValidatorConfig {
  [key: string]: string; // AJV ID -> file path
}

const SCHEMA_CONFIG: SchemaValidatorConfig = {
  'SiteDocument': join(__dirname, '..', '..', '..', 'schema', 'site-document.schema.json'),
  'ThemeTokens': join(__dirname, '..', '..', '..', 'schema', 'theme-tokens.schema.json'),
  'ContentIndex': join(__dirname, '..', '..', '..', 'schema', 'content.schema.json'),
};

/**
 * Validator class that creates AJV instances for validating JSON schemas.
 */
export class SchemaValidator {
  private ajv: Ajv;

  /**
   * Create a new SchemaValidator instance with pre-loaded schemas.
   */
  constructor() {
    this.ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(this.ajv);
    this.loadAllSchemas();
  }

  /**
   * Load all registered schemas into the AJV instance.
   */
  private loadAllSchemas(): void {
    Object.entries(SCHEMA_CONFIG).forEach(([id, filePath]) => {
      try {
        const schemaContent = readFileSync(filePath, 'utf-8');
        this.ajv.addSchema(JSON.parse(schemaContent), id);
      } catch (error) {
        console.error(`Failed to load schema ${id}:`, error);
      }
    });
  }

  /**
   * Validate a JSON document against a specific schema.
   * @param document - The JSON document to validate.
   * @param schemaName - The name/ID of the schema to use (e.g., 'SiteDocument').
   * @returns true if valid, false otherwise.
   */
  validate(document: unknown, schemaName: string): boolean {
    const isValid = this.ajv.validate(schemaName, document);
    return isValid;
  }

  /**
   * Validate a JSON document and return validation errors.
   * @param document - The JSON document to validate.
   * @param schemaName - The name/ID of the schema to use.
   * @returns Validation errors (empty array if valid).
   */
  validateAndGetErrors(document: unknown, schemaName: string): Array<{
    instancePath: string;
    keyword: string;
    message: string;
  }> {
    const validate = this.ajv.getSchema(schemaName);
    if (!validate) {
      throw new Error(`Schema "${schemaName}" not found. Available schemas: ${Object.keys(SCHEMA_CONFIG).join(', ')}`);
    }

    this.ajv.validate(validate, document);
    return this.ajv.errors || [];
  }

  /**
   * Get an AJV validation function for a specific schema.
   * @param schemaName - The name/ID of the schema to use.
   * @returns An AJV compile call that returns a validation function.
   */
  getValidator(schemaName: string): () => boolean {
    const validate = this.ajv.getSchema(schemaName);
    if (!validate) {
      throw new Error(`Schema "${schemaName}" not found.`);
    }
    return (document: unknown) => this.ajv.validate(validate, document);
  }

  /**
   * Check if a schema is registered and valid.
   */
  hasSchema(schemaName: string): boolean {
    const validate = this.ajv.getSchema(schemaName);
    return !!validate;
  }

  /**
   * Get available schema names for validation.
   */
  getSchemas(): string[] {
    return Object.keys(SCHEMA_CONFIG).filter(name => this.hasSchema(name));
  }
}

/**
 * Create a validator instance and return it.
 */
export function createValidator(): SchemaValidator {
  return new SchemaValidator();
}
