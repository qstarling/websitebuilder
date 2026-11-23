/**
 * @fileoverview Tests for SiteDocument model and factory functions.
 */

import { describe, test, expect } from 'vitest';
import {
  createEmptyDocument,
  createAndValidateDocument,
  validateDocument,
  getDefaultTokens,
  createWithTokens,
  serializeDocument,
  parseDocument,
  migrateDocument,
} from './index';
import { SCHEMA_VERSION } from './index';

describe('SiteDocument', () => {
  describe('SCHEMA_VERSION', () => {
    test('should have the correct version number', () => {
      expect(SCHEMA_VERSION).toBe(3);
    });
  });

  describe('createEmptyDocument', () => {
    test('should create a document with default tokens', () => {
      const doc = createEmptyDocument();
      
      expect(doc.schemaVersion).toBe(3);
      expect(doc.pages).toEqual({});
      expect(doc.nodes).toEqual({});
      expect(doc.animations).toEqual({});
      expect(doc.scenes).toEqual({});
      expect(doc.assets).toEqual({});
      
      // Check default tokens
      expect(doc.tokens.colors.primary).toBe('#3b82f6');
      expect(doc.tokens.colors.secondary).toBe('#8b5cf6');
      expect(doc.tokens.spacing.md).toBe(16);
    });
  });

  describe('validateDocument', () => {
    test('should validate a properly formed document', () => {
      const doc = createEmptyDocument();
      const result = validateDocument(doc);
      
      expect(result).toBe(true);
    });

    test('should reject missing tokens', () => {
      const invalidDoc = {
        schemaVersion: 3,
        pages: {},
        nodes: {},
        // Missing tokens property
        animations: {},
        scenes: {},
        assets: {},
      };
      
      expect(validateDocument(invalidDoc)).toBe(false);
    });

    test('should reject missing required token fields', () => {
      const invalidDoc = createEmptyDocument();
      delete (invalidDoc.tokens as any).colors;
      
      expect(validateDocument(invalidDoc)).toBe(false);
    });
  });

  describe('document serialization', () => {
    test('should round-trip a valid document', () => {
      const doc = createEmptyDocument();
      const json = serializeDocument(doc);

      expect(json).not.toBeNull();
      expect(parseDocument(json as string)).toEqual(doc);
    });

    test('should reject malformed JSON and unsupported versions', () => {
      expect(parseDocument('{')).toBeNull();
      expect(migrateDocument({ ...createEmptyDocument(), schemaVersion: 2 })).toBeNull();
    });

    test('should reject partial raw data instead of silently filling required fields', () => {
      expect(createAndValidateDocument({ tokens: getDefaultTokens() })).toBeNull();
    });
  });
});