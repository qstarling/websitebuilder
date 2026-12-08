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
    // A model3d node must name its scene and label, which version 9 checks.
    const properties = (type: string) => (type === 'model3d' ? { properties: { sceneId: 's', label: 'Model' } } : {});
    for (const type of types) {
      expect(validator.validateDef({ id: 'n', type, parentId: null, ...properties(type) }, 'SiteDocument', 'Node'), type).toBe(true);
    }
    expect(validator.validateDef({ id: 'n', type: 'model3d', parentId: null }, 'SiteDocument', 'Node')).toBe(false);
    expect(validator.validateDef({ id: 'n', type: 'nope', parentId: null }, 'SiteDocument', 'Node')).toBe(false);
  });

  it('validates the timelines a node plays and what starts them', () => {
    const node = (animations: unknown) => ({ id: 'n', type: 'text', parentId: null, animations });
    const valid = (animations: unknown) => validator.validateDef(node(animations), 'SiteDocument', 'Node');
    expect(valid([{ timelineId: 'fade-in', trigger: 'load' }])).toBe(true);
    expect(valid([{ timelineId: 'a', trigger: 'hover', iterations: 3 }, { timelineId: 'b', trigger: 'in-view', iterations: 'infinite' }])).toBe(true);
    expect(valid([{ timelineId: 'a', trigger: 'click', triggerNodeId: 'b', delay: 5 }])).toBe(true);
    expect(valid([{ timelineId: 'a', trigger: 'press' }])).toBe(false);
    expect(valid([{ trigger: 'load' }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 0 }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 1.5 }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', iterations: 'forever' }])).toBe(false);
    expect(valid([{ timelineId: 'a', trigger: 'load', speed: 5 }])).toBe(false);
    expect(valid({ timelineId: 'a', trigger: 'load' })).toBe(false);
  });

  describe('vector nodes', () => {
    const vector = (properties: unknown, type = 'vector') => ({ id: 'v', type, parentId: null, properties });
    const valid = (properties: unknown, type?: string) => validator.validateDef(vector(properties, type), 'SiteDocument', 'Node');
    const shape = (extra: Record<string, unknown>) => ({ id: 's', type: 'rect', ...extra });

    it('accepts a drawing with every shape field', () => {
      expect(valid({
        label: 'Logo',
        viewBox: '0 0 200 100.5',
        shapes: [
          shape({ name: 'Back', x: 0, y: 0, width: 10, height: 5, rx: 1, ry: 1, rotation: 45, fill: '#fff', stroke: 'none', strokeWidth: 0 }),
          { id: 'p', type: 'path', d: 'M0,0 L10 10 C1.5e1 .5.5 3 Z', fillRule: 'evenodd', strokeLinecap: 'round', strokeLinejoin: 'bevel' },
        ],
        extra: true,
      })).toBe(true);
    });

    it.each([
      ['a malformed viewBox', { viewBox: '0 0 <script>' }],
      ['a viewBox with three numbers', { viewBox: '0 0 100' }],
      ['a label that is not text', { label: 3 }],
      ['shapes that are not a list', { shapes: {} }],
      ['a shape with an unknown field', { shapes: [shape({ onclick: 'x' })] }],
      ['a negative width', { shapes: [shape({ width: -1 })] }],
      ['a negative stroke width', { shapes: [shape({ strokeWidth: -1 })] }],
      ['an unknown fill rule', { shapes: [shape({ fillRule: 'winding' })] }],
      ['an unknown line cap', { shapes: [shape({ strokeLinecap: 'flat' })] }],
      ['an unknown line join', { shapes: [shape({ strokeLinejoin: 'arc' })] }],
      ['path data with markup', { shapes: [{ id: 'p', type: 'path', d: 'M0 0"/><script>' }] }],
      ['more than 2000 shapes', { shapes: Array.from({ length: 2001 }, (_, i) => shape({ id: `s${i}` })) }],
    ])('rejects %s', (_label, properties) => {
      expect(valid(properties)).toBe(false);
    });

    it('checks shapes only on vector nodes', () => {
      expect(valid({ viewBox: 'anything', shapes: 'free-form' }, 'frame')).toBe(true);
    });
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
