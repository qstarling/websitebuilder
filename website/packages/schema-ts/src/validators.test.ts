import { describe, expect, it } from 'vitest';
import { createValidator, isCssColor } from './validators.js';
import { SCHEMA_VERSION } from './generated/schemas.js';
import type { SiteDocument } from './generated/types.js';

const validDocument = (): SiteDocument => ({
  schemaVersion: SCHEMA_VERSION,
  tokens: {
    colors: { primary: '#3b82f6', secondary: '#8b5cf6', background: 'transparent', surface: '#ffffff' },
    spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 },
    typography: {
      fontFamily: { sans: 'Inter', serif: 'Georgia', mono: 'monospace' },
      fontSize: { xs: 12, sm: 14, md: 16, lg: 18, xl: 20 },
      fontWeight: { regular: 400, medium: 500, bold: 700 },
      lineHeight: { tight: 1.25, normal: 1.5, relaxed: 1.75 },
    },
  },
  pages: { home: { id: 'home', route: '/', title: 'Home' } },
  nodes: { h1: { id: 'h1', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hi' } } },
  animations: {},
  scenes: {},
  assets: {},
});

describe('SchemaValidator', () => {
  const validator = createValidator();

  it('registers every schema', () => {
    expect(validator.getSchemas().sort()).toEqual(['ContentIndex', 'SiteDocument', 'ThemeTokens']);
  });

  it('accepts a valid document', () => {
    expect(validator.validate(validDocument(), 'SiteDocument')).toBe(true);
  });

  it('follows the cross-file $ref into theme tokens', () => {
    const doc = validDocument();
    doc.tokens.colors.primary = 'not-a-color';
    const errors = validator.validateAndGetErrors(doc, 'SiteDocument');
    expect(errors.some((e) => e.instancePath === '/tokens/colors/primary')).toBe(true);
  });

  it('follows the cross-file $ref into the content index', () => {
    const doc = { ...validDocument(), content: { posts: [{ id: 'a', route: 'no-slash', title: 'A', body: '' }], projects: [] } };
    expect(validator.validate(doc, 'SiteDocument')).toBe(false);
    doc.content.posts[0].route = '/a';
    expect(validator.validate(doc, 'SiteDocument')).toBe(true);
  });

  it('takes the document version from the schema', () => {
    expect(validator.validate({ ...validDocument(), schemaVersion: SCHEMA_VERSION + 1 }, 'SiteDocument')).toBe(false);
  });

  it('accepts every node type the editor model defines and rejects unknown ones', () => {
    const types = ['root', 'frame', 'section', 'container', 'text', 'heading', 'image', 'button', 'vector', 'model3d', 'component', 'interactive'];
    for (const type of types) {
      expect(validator.validateDef({ id: 'n', type, parentId: null }, 'SiteDocument', 'Node'), type).toBe(true);
    }
    expect(validator.validateDef({ id: 'n', type: 'nope', parentId: null }, 'SiteDocument', 'Node')).toBe(false);
  });

  it('validates the timelines a node plays and what starts them', () => {
    const node = (animations: unknown) => ({ id: 'n', type: 'text', parentId: null, animations });
    const valid = (animations: unknown) => validator.validateDef(node(animations), 'SiteDocument', 'Node');
    expect(valid([{ timelineId: 'fade-in', trigger: 'load' }])).toBe(true);
    expect(valid([{ timelineId: 'a', trigger: 'hover', iterations: 3 }, { timelineId: 'b', trigger: 'in-view', iterations: 'infinite' }])).toBe(true);
    expect(valid([{ timelineId: 'a', trigger: 'click' }])).toBe(false);
    expect(valid([{ trigger: 'load' }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 0 }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 1.5 }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 'forever' }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', delay: 5 }])).toBe(false);
    expect(valid({ timelineId: 'a', trigger: 'load' })).toBe(false);
  });

  it('validates 3D vectors as exactly three numbers', () => {
    const camera = (position: unknown) => ({ type: 'perspective', position });
    expect(validator.validateDef(camera([0, 1, 2]), 'SiteDocument', 'CameraSettings')).toBe(true);
    expect(validator.validateDef(camera([0, 1]), 'SiteDocument', 'CameraSettings')).toBe(false);
    expect(validator.validateDef(camera([0, 1, 2, 3]), 'SiteDocument', 'CameraSettings')).toBe(false);
  });

  it('throws a helpful error for unknown schemas and definitions', () => {
    expect(() => validator.validate({}, 'Nope' as never)).toThrow(/not found/);
    expect(() => validator.validateDef({}, 'SiteDocument', 'Nope')).toThrow(/Nope/);
  });
});

describe('isCssColor', () => {
  it.each([
    '#fff',
    '#FFFA',
    '#3b82f6',
    '#3b82f680',
    'rgb(0, 0, 0)',
    'rgba(255,255,255,0.5)',
    'rgb(0 0 0 / 50%)',
    'hsl(210deg 50% 40%)',
    'hsla(0, 0%, 0%, 0.5)',
    'oklch(0.7 0.1 200)',
    'transparent',
    'currentColor',
    'RebeccaPurple',
  ])('accepts %s', (value) => {
    expect(isCssColor(value)).toBe(true);
  });
  it.each([
    'not-a-color',
    'notacolor',
    '#xyz',
    '#12345',
    '',
    '12px',
    'rgb(anything at all)',
    'rgb(0, 0)',
    'rgb(0, 0, 0, 0, 0)',
    'rgb(var(--x), 0, 0)',
    'rgb(0, 0, 0 / 1)',
    'rgb(0 0 0) red',
    ' red',
    'url(x)',
  ])('rejects %s', (value) => {
    expect(isCssColor(value)).toBe(false);
  });
});
