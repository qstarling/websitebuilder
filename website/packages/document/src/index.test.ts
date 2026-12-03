/**
 * @fileoverview Tests for SiteDocument model and factory functions.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import {
  addNodeToParent,
  createEmptyDocument,
  createAndValidateDocument,
  validateDocument,
  getDefaultTokens,
  serializeDocument,
  parseDocument,
  migrateDocument,
  buildChildrenIndex,
  createNode,
  createUniqueId,
  getChildren,
  getDescendantIds,
  getDocumentErrors,
  getNodeErrors,
  getTokenErrors,
  getRootNodesForPage,
  removeNodeWithDescendants,
  validateNode,
  type SiteDocument,
} from './index';
import { SCHEMA_VERSION } from './index';

describe('SiteDocument', () => {
  describe('SCHEMA_VERSION', () => {
    test('should have the correct version number', () => {
      expect(SCHEMA_VERSION).toBe(9);
    });
  });

  describe('createEmptyDocument', () => {
    test('should create a document with default tokens', () => {
      const doc = createEmptyDocument();
      
      expect(doc.schemaVersion).toBe(9);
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

  describe('addNodeToParent', () => {
    test('orders a new node among its siblings, not by document-wide node count', () => {
      let doc = createEmptyDocument();
      doc.pages.home = { id: 'home', route: '/', title: 'Home' };
      doc.pages.about = { id: 'about', route: '/about', title: 'About' };

      const orders: number[] = [];
      for (let i = 0; i < 3; i++) {
        const result = addNodeToParent(doc, 'home', 'text');
        doc = result.document;
        orders.push(result.node.order ?? -1);
      }
      expect(orders).toEqual([0, 1, 2]);

      // Three nodes already exist elsewhere, but this is the first child of "about".
      expect(addNodeToParent(doc, 'about', 'text').node.order).toBe(0);
    });

    test('applies the initial properties it is given', () => {
      const doc = createEmptyDocument();
      const { node } = addNodeToParent(doc, 'home', 'heading', { text: 'New heading' });
      expect(node.properties).toEqual({ text: 'New heading' });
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

  describe('getRootNodesForPage', () => {
    test("returns only the page's own top-level nodes", () => {
      const doc = createEmptyDocument();
      doc.pages.a = { id: 'a', route: '/', title: 'A' };
      doc.pages.b = { id: 'b', route: '/b', title: 'B' };
      doc.nodes.x2 = createNode('x2', 'text', 'a', 1);
      doc.nodes.x1 = createNode('x1', 'text', 'a', 0);
      doc.nodes.y = createNode('y', 'text', 'b', 0);
      doc.nodes.child = createNode('child', 'text', 'x1', 0);
      doc.nodes.detached = createNode('detached', 'text', null, 0);
      doc.nodes.orphan = createNode('orphan', 'text', 'missing', 0);

      expect(getRootNodesForPage(doc, 'a').map((n) => n.id)).toEqual(['x1', 'x2']);
      expect(getRootNodesForPage(doc, 'b').map((n) => n.id)).toEqual(['y']);
    });
  });

  describe('children index', () => {
    const tree = (): SiteDocument => {
      const doc = createEmptyDocument();
      doc.pages.home = { id: 'home', route: '/', title: 'Home' };
      doc.nodes.s = createNode('s', 'section', 'home', 0);
      doc.nodes.b = createNode('b', 'text', 's', 1);
      doc.nodes.a = createNode('a', 'text', 's', 0);
      doc.nodes.deep = createNode('deep', 'text', 'a', 0);
      doc.nodes.other = createNode('other', 'text', 'elsewhere', 0);
      return doc;
    };

    test('groups children by parent in order', () => {
      const doc = tree();
      const index = buildChildrenIndex(doc);
      expect(index.get('s')?.map((n) => n.id)).toEqual(['a', 'b']);
      expect(getChildren(doc, 's', index)).toEqual(getChildren(doc, 's'));
      expect(getChildren(doc, 'nobody', index)).toEqual([]);
    });

    test('finds descendants and removes a subtree', () => {
      const doc = tree();
      expect([...getDescendantIds(doc, 'home')].sort()).toEqual(['a', 'b', 'deep', 's']);
      expect(Object.keys(removeNodeWithDescendants(doc, 's').nodes)).toEqual(['other']);
    });

    test('stays fast on a deep tree', () => {
      const doc = createEmptyDocument();
      let parent = 'home';
      for (let i = 0; i < 20000; i++) {
        doc.nodes[`n${i}`] = createNode(`n${i}`, 'container', parent, 0);
        parent = `n${i}`;
      }
      // CPU time rather than wall-clock time, which a busy machine stretches.
      const start = process.cpuUsage();
      expect(getDescendantIds(doc, 'home').size).toBe(20000);
      const { user, system } = process.cpuUsage(start);
      // The old per-parent scan was quadratic: 20k nodes took many seconds.
      expect((user + system) / 1000).toBeLessThan(1000);
    });

    test('does not loop on a parent cycle', () => {
      const doc = createEmptyDocument();
      doc.nodes.p = createNode('p', 'container', 'q', 0);
      doc.nodes.q = createNode('q', 'container', 'p', 0);
      expect([...getDescendantIds(doc, 'p')].sort()).toEqual(['p', 'q']);
    });
  });

  describe('new ids', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    test('createUniqueId draws again until the id is free', () => {
      const tried: string[] = [];
      const id = createUniqueId('text', (candidate) => tried.push(candidate) <= 2);
      expect(tried).toHaveLength(3);
      expect(id).toBe(tried[2]);
      expect(id).toMatch(/^text-[0-9a-z]{6}$/);
    });

    test('addNodeToParent never overwrites an existing node', () => {
      const doc = createEmptyDocument();
      doc.pages.home = { id: 'home', route: '/', title: 'Home' };
      doc.nodes['text-iiiiii'] = createNode('text-iiiiii', 'text', 'home', 0, { text: 'keep me' });
      // 0.5 is "0.i" in base 36, so the first draw is "text-iiiiii"; later draws give "text-999999".
      let calls = 0;
      vi.spyOn(Math, 'random').mockImplementation(() => (++calls <= 6 ? 0.5 : 0.25));

      const { document, node } = addNodeToParent(doc, 'home', 'text');
      expect(node.id).toBe('text-999999');
      expect(document.nodes['text-iiiiii']).toEqual(doc.nodes['text-iiiiii']);
      expect(Object.keys(document.nodes).sort()).toEqual(['text-999999', 'text-iiiiii']);
    });

    test('addNodeToParent does not reuse a page id', () => {
      const doc = createEmptyDocument();
      doc.pages['text-iiiiii'] = { id: 'text-iiiiii', route: '/', title: 'Home' };
      let calls = 0;
      vi.spyOn(Math, 'random').mockImplementation(() => (++calls <= 6 ? 0.5 : 0.25));
      expect(addNodeToParent(doc, 'text-iiiiii', 'text').node.id).toBe('text-999999');
    });
  });

  describe('key and id agreement', () => {
    const docWith = (mutate: (doc: SiteDocument) => void): SiteDocument => {
      const doc = createEmptyDocument();
      doc.pages.home = { id: 'home', route: '/', title: 'Home' };
      doc.nodes.h = createNode('h', 'heading', 'home', 0, { text: 'Hi' });
      mutate(doc);
      return doc;
    };

    test('accepts matching keys', () => {
      const doc = docWith(() => {});
      expect(createAndValidateDocument(doc)).not.toBeNull();
      expect(validateDocument(doc)).toBe(true);
      expect(getDocumentErrors(doc)).toEqual([]);
    });

    test.each([
      ['pages', (doc: SiteDocument) => (doc.pages.home.id = 'other')],
      ['nodes', (doc: SiteDocument) => (doc.nodes.h.id = 'other')],
    ])('rejects a %s entry whose id differs from its key', (map, mutate) => {
      const doc = docWith(mutate);
      expect(createAndValidateDocument(doc)).toBeNull();
      expect(validateDocument(doc)).toBe(false);
      expect(parseDocument(JSON.stringify(doc))).toBeNull();
      const key = map === 'pages' ? 'home' : 'h';
      expect(getDocumentErrors(doc)).toEqual([
        { path: `/${map}/${key}/id`, message: `id "other" does not match its key "${key}"` },
      ]);
    });
  });

  describe('validation errors', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    test('returns schema errors with paths and logs nothing', () => {
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      const doc = createEmptyDocument();
      doc.tokens.colors.primary = 'not-a-color';

      expect(createAndValidateDocument(doc)).toBeNull();
      expect(validateDocument(doc)).toBe(false);
      const errors = getDocumentErrors(doc);
      expect(errors.map((e) => e.path)).toContain('/tokens/colors/primary');
      expect(errors.every((e) => typeof e.message === 'string' && e.message.length > 0)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });

    test('reports a wrong version together with other problems', () => {
      const doc = createEmptyDocument();
      doc.tokens.colors.primary = 'not-a-color';
      doc.nodes.n = { ...createNode('n', 'text', null), id: 'm' };
      expect(getDocumentErrors({ ...doc, schemaVersion: 2 }).map((e) => e.path)).toEqual([
        '/schemaVersion',
        '/tokens/colors/primary',
        '/nodes/n/id',
      ]);
    });

    test('accepts image variants with or without their full SHA-256, and rejects a malformed one', () => {
      const file = 'hero-320w.abcdef012345.avif';
      const withVariant = (extra: Record<string, unknown>): SiteDocument => ({
        ...createEmptyDocument(),
        assets: {
          'img-0123456789abcdef': {
            id: 'img-0123456789abcdef',
            type: 'image',
            url: `https://assets.example.com/files/${file}`,
            variants: [{ url: `https://assets.example.com/files/${file}`, file, mimeType: 'image/avif', width: 320, height: 160, ...extra }],
          },
        },
      });
      // Documents written before the pipeline stored the field stay valid, at the same schema version.
      expect(getDocumentErrors(withVariant({}))).toEqual([]);
      expect(getDocumentErrors(withVariant({ sha256: 'abcdef012345'.padEnd(64, '0') }))).toEqual([]);
      expect(getDocumentErrors(withVariant({ sha256: 'ABCDEF012345'.padEnd(64, '0') })).map((e) => e.path)).toEqual([
        '/assets/img-0123456789abcdef/variants/0/sha256',
      ]);
    });

    test('reports missing fields and wrong versions', () => {
      expect(getDocumentErrors(null)).toEqual([{ path: '', message: 'must be an object' }]);
      expect(getDocumentErrors({ ...createEmptyDocument(), schemaVersion: 2 })).toEqual([
        { path: '/schemaVersion', message: `must be ${SCHEMA_VERSION}` },
      ]);
      const { nodes: _nodes, ...rest } = createEmptyDocument();
      expect(getDocumentErrors(rest).map((e) => e.path)).toEqual(['/nodes']);
    });
  });

  describe('getNodeErrors', () => {
    test('accepts a valid node', () => {
      const node = createNode('n', 'text', 'home', 0, { text: 'Hi' });
      expect(getNodeErrors(node)).toEqual([]);
      expect(validateNode(node, 'n')).toBe(true);
    });

    test('reports the failing field', () => {
      const node = { ...createNode('n', 'text', 'home'), type: 'nope' };
      expect(validateNode(node)).toBe(false);
      expect(getNodeErrors(node).map((e) => e.path)).toContain('/type');
    });

    test('checks the id against the key when one is given', () => {
      const node = createNode('n', 'text', 'home');
      expect(getNodeErrors(node, 'm')).toEqual([{ path: '/id', message: 'id "n" does not match its key "m"' }]);
      expect(validateNode(node)).toBe(true);
    });
  });

  describe('getTokenErrors', () => {
    test('accepts the default tokens and points at a bad value', () => {
      const tokens = createEmptyDocument().tokens;
      expect(getTokenErrors(tokens)).toEqual([]);
      const issues = getTokenErrors({ ...tokens, colors: { ...tokens.colors, primary: 'not a color' } });
      expect(issues.map((issue) => issue.path)).toEqual(['/colors/primary']);
      expect(getTokenErrors({ ...tokens, spacing: { ...tokens.spacing, md: -4 } }).map((issue) => issue.path)).toEqual(['/spacing/md']);
    });
  });
});
