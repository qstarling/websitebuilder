/**
 * @fileoverview AJV-based validation for SiteDocument data.
 */

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import type {
  AssetRef,
  Node,
  Page,
  Scene3D,
  SiteDocument,
  ThemeTokens,
  Timeline,
} from './index';

const tokensSchema: object = {
  type: 'object',
  required: ['colors', 'spacing', 'typography'],
  additionalProperties: false,
  properties: {
    colors: {
      type: 'object',
      required: ['primary', 'secondary', 'background', 'surface'],
      additionalProperties: { type: 'string' },
      properties: {
        primary: { type: 'string', format: 'color' },
        secondary: { type: 'string', format: 'color' },
        background: { type: 'string', format: 'color' },
        surface: { type: 'string', format: 'color' },
        textPrimary: { type: 'string', format: 'color' },
        textSecondary: { type: 'string', format: 'color' },
        border: { type: 'string', format: 'color' },
      },
    },
    spacing: {
      type: 'object',
      required: ['xs', 'sm', 'md', 'lg', 'xl', 'xxl'],
      additionalProperties: false,
      properties: {
        xs: { type: 'number', minimum: 0 },
        sm: { type: 'number', minimum: 0 },
        md: { type: 'number', minimum: 0 },
        lg: { type: 'number', minimum: 0 },
        xl: { type: 'number', minimum: 0 },
        xxl: { type: 'number', minimum: 0 },
      },
    },
    typography: {
      type: 'object',
      required: ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight'],
      additionalProperties: false,
      properties: {
        fontFamily: {
          type: 'object',
          required: ['sans', 'serif', 'mono'],
          additionalProperties: false,
          properties: {
            sans: { type: 'string' },
            serif: { type: 'string' },
            mono: { type: 'string' },
          },
        },
        fontSize: {
          type: 'object',
          required: ['xs', 'sm', 'md', 'lg', 'xl'],
          additionalProperties: false,
          properties: {
            xs: { type: 'number', minimum: 0 },
            sm: { type: 'number', minimum: 0 },
            md: { type: 'number', minimum: 0 },
            lg: { type: 'number', minimum: 0 },
            xl: { type: 'number', minimum: 0 },
          },
        },
        fontWeight: {
          type: 'object',
          required: ['regular', 'medium', 'bold'],
          additionalProperties: false,
          properties: {
            regular: { type: 'number', minimum: 0 },
            medium: { type: 'number', minimum: 0 },
            bold: { type: 'number', minimum: 0 },
          },
        },
        lineHeight: {
          type: 'object',
          required: ['tight', 'normal', 'relaxed'],
          additionalProperties: false,
          properties: {
            tight: { type: 'number', minimum: 0 },
            normal: { type: 'number', minimum: 0 },
            relaxed: { type: 'number', minimum: 0 },
          },
        },
      },
    },
  },
};

const pageSchema: object = {
  type: 'object',
  required: ['id', 'route', 'title'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    route: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    layout: { type: 'string' },
  },
};

const nodeSchema: object = {
  type: 'object',
  required: ['id', 'type'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    type: { enum: ['text', 'heading', 'image', 'container', 'section', 'interactive', 'component'] },
    parentId: { type: ['string', 'null'] },
    order: { type: ['number', 'null'] },
    properties: { type: 'object' },
  },
};

const timelineSchema: object = {
  type: 'object',
  required: ['id', 'type', 'keyframes'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    type: { enum: ['fade', 'slide', 'scale', 'rotate', 'custom'] },
    keyframes: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['time', 'properties'],
        properties: {
          time: { type: 'number', minimum: 0 },
          properties: { type: 'object' },
        },
      },
    },
    easing: { type: ['string', 'null'] },
  },
};

const cameraSchema: object = {
  type: 'object',
  required: ['type'],
  additionalProperties: true,
  properties: {
    type: { enum: ['perspective', 'orthographic'] },
    fov: { type: 'number' },
    position: { type: 'array', minItems: 3, maxItems: 3 },
    target: { type: 'array', minItems: 3, maxItems: 3 },
    up: { type: 'array', minItems: 3, maxItems: 3 },
  },
};

const hotspotSchema: object = {
  type: 'object',
  required: ['id', 'position', 'label', 'type'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    position: { type: 'array', minItems: 3, maxItems: 3 },
    label: { type: 'string' },
    type: { enum: ['button', 'link', 'info', 'navigation'] },
    url: { type: ['string', 'null'] },
  },
};

const sceneSchema: object = {
  type: 'object',
  required: ['id', 'modelUrl', 'camera'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    modelUrl: { type: 'string', format: 'uri' },
    camera: cameraSchema,
    hotspots: {
      type: 'array',
      minItems: 0,
      items: hotspotSchema,
    },
  },
};

const assetSchema: object = {
  type: 'object',
  required: ['id', 'type', 'url'],
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    type: { enum: ['image', 'model', 'font', 'audio', 'video'] },
    url: { type: 'string', format: 'uri' },
    mimeType: { type: 'string' },
  },
};

// Main schema for SiteDocument
const siteDocumentSchema: object = {
  type: 'object',
  required: ['schemaVersion', 'tokens', 'pages', 'nodes', 'animations'],
  additionalProperties: true,
  properties: {
    schemaVersion: { type: 'number' },
    tokens: tokensSchema,
    pages: {
      type: 'object',
      additionalProperties: pageSchema,
    },
    nodes: {
      type: 'object',
      additionalProperties: nodeSchema,
    },
    animations: {
      type: 'object',
      additionalProperties: timelineSchema,
    },
    scenes: {
      type: 'object',
      additionalProperties: sceneSchema,
    },
    assets: {
      type: 'object',
      additionalProperties: assetSchema,
    },
  },
};

// Setup AJV
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats.default(ajv);
ajv.addFormat('color', {
  type: 'string',
  validate: (value: string) =>
    /^#[0-9a-fA-F]{3,8}$/.test(value) ||
    /^(?:rgb|rgba|hsl|hsla)\(.+\)$/i.test(value) ||
    /^[a-zA-Z]+$/.test(value),
});

// Compile and validate the main schema
const validator = ajv.compile<SiteDocument>(siteDocumentSchema as unknown as object);

// Export validators
export const validateSchema = (doc: SiteDocument) => {
  const isValid = validator(doc);
  
  // Extract any errors for debugging
  if (!isValid && validator.errors) {
    console.warn('Validation errors:', JSON.stringify(validator.errors, null, 2));
  }
  
  return isValid;
};

export { ajv };

// Re-export individual schema validators for testing
export const validateTokens = (tokens: ThemeTokens): boolean => {
  const tokensValidator = ajv.compile(tokensSchema as unknown as object);
  return tokensValidator(tokens);
};

export const validatePage = (page: Page): boolean => {
  const pageValidator = ajv.compile(pageSchema as unknown as object);
  return pageValidator(page);
};

export const validateNode = (node: Node): boolean => {
  const nodeValidator = ajv.compile(nodeSchema as unknown as object);
  return nodeValidator(node);
};

export const validateTimeline = (timeline: Timeline): boolean => {
  const timelineValidator = ajv.compile(timelineSchema as unknown as object);
  return timelineValidator(timeline);
};

export const validateScene = (scene: Scene3D): boolean => {
  const sceneValidator = ajv.compile(sceneSchema as unknown as object);
  return sceneValidator(scene);
};

export const validateAsset = (asset: AssetRef): boolean => {
  const assetValidator = ajv.compile(assetSchema as unknown as object);
  return assetValidator(asset);
};