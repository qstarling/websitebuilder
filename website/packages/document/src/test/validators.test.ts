import { describe, it, expect } from 'vitest';
import { validateSchema } from '../schema-validators';
import { createEmptyDocument } from '../index';

describe('Document Validation Tests', () => {
  // 1. Valid document acceptance
  it('should accept a valid base document', () => {
    const doc = createEmptyDocument();
    const isValid = validateSchema(doc);
    expect(isValid).toBe(true);
  });

  // 2. Missing required tokens
  it('should fail validation when required tokens are missing', () => {
    const doc = createEmptyDocument();
    delete doc.tokens.colors;
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 3. Invalid color format
  it('should fail validation for invalid color formats', () => {
    const doc = createEmptyDocument();
    doc.tokens.colors.primary = 'not-a-color';
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 4. Negative spacing values
  it('should fail validation for negative spacing values', () => {
    const doc = createEmptyDocument();
    doc.tokens.spacing.sm = -8;
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 5. Missing required page fields
  it('should fail validation when a page is missing required fields', () => {
    const doc = createEmptyDocument();
    doc.pages['home'] = {
      id: 'home',
      // route and title are missing
    };
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 6. Invalid node type (enum)
  it('should fail validation for an invalid node type', () => {
    const doc = createEmptyDocument();
    doc.nodes['n1'] = {
      id: 'n1',
      type: 'invalid-type',
    };
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 7. Invalid animation type (enum)
  it('should fail validation for an invalid animation type', () => {
    const doc = createEmptyDocument();
    doc.animations['a1'] = {
      id: 'a1',
      type: 'invalid-animation',
      keyframes: [{ time: 0, properties: {} }],
    };
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 8. Empty pages/nodes objects
  it('should accept empty pages/nodes objects as valid (if schema allows)', () => {
    // The current schema says pages and nodes are required and additionalProperties is allowed.
    // If the schema allows empty objects, this should be true.
    const doc = createEmptyDocument();
    doc.pages = {};
    doc.nodes = {};
    const isValid = validateSchema(doc);
    expect(isValid).toBe(true);
  });

  // 9. Missing schemaVersion
  it('should fail validation when schemaVersion is missing', () => {
    const doc = createEmptyDocument();
    delete doc.schemaVersion;
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });

  // 10. Non-numeric schemaVersion
  it('should fail validation for a non-numeric schemaVersion', () => {
    const doc = createEmptyDocument();
    doc.schemaVersion = '3';
    const isValid = validateSchema(doc);
    expect(isValid).toBe(false);
  });
  it('should accept flow rules on a node and reject malformed ones', () => {
    const doc = createEmptyDocument();
    doc.nodes['row'] = {
      id: 'row',
      type: 'container',
      parentId: null,
      flow: [
        { breakpoint: 'base', direction: 'column' },
        { breakpoint: 'md', direction: 'row', gap: 16, padding: 8, align: 'center', justify: 'space-between', wrap: true },
      ],
    };
    expect(validateSchema(doc)).toBe(true);
    for (const bad of [{ breakpoint: 'base' }, { breakpoint: 'base', direction: 'diagonal' }, { breakpoint: 'base', direction: 'row', gap: -1 }]) {
      expect(validateSchema({ ...doc, nodes: { row: { ...doc.nodes['row'], flow: [bad] } } } as never)).toBe(false);
    }
  });
});
