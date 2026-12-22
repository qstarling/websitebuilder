import { describe, expect, it } from 'vitest';
import { createEmptyDocument, migrateDocument, parseDocument, SCHEMA_VERSION } from '../index';
import { runMigrations, type MigrationRegistry } from '../migrations';

describe('runMigrations', () => {
  const registry: MigrationRegistry = {
    1: (doc) => ({ ...doc, steps: [...((doc.steps as string[]) ?? []), '1->2'] }),
    2: (doc) => ({ ...doc, steps: [...((doc.steps as string[]) ?? []), '2->3'] }),
  };

  it('runs every step from the document version up to the target, in order', () => {
    const result = runMigrations({ schemaVersion: 1 }, 3, registry);
    expect(result).toEqual({ schemaVersion: 3, steps: ['1->2', '2->3'] });
  });

  it('starts from the middle of the chain', () => {
    expect(runMigrations({ schemaVersion: 2 }, 3, registry)).toEqual({ schemaVersion: 3, steps: ['2->3'] });
  });

  it('owns the version number, so a migration cannot forget or skip it', () => {
    const sloppy: MigrationRegistry = { 1: () => ({ schemaVersion: 99 }) };
    expect(runMigrations({ schemaVersion: 1 }, 2, sloppy)).toEqual({ schemaVersion: 2 });
  });

  it('does not mutate its input', () => {
    const input = { schemaVersion: 1, nested: { a: 1 } };
    const mutating: MigrationRegistry = {
      1: (doc) => {
        (doc.nested as { a: number }).a = 2;
        return doc;
      },
    };
    runMigrations(input, 2, mutating);
    expect(input).toEqual({ schemaVersion: 1, nested: { a: 1 } });
  });

  it('returns the data unchanged when already at the target version', () => {
    expect(runMigrations({ schemaVersion: 3, x: 1 }, 3, {})).toEqual({ schemaVersion: 3, x: 1 });
  });

  it.each([
    ['a missing step in the chain', { schemaVersion: 1 }, { 1: (d: Record<string, unknown>) => d }],
    ['a version newer than the target', { schemaVersion: 4 }, registry],
    ['a non-integer version', { schemaVersion: 2.5 }, registry],
    ['a string version', { schemaVersion: '2' }, registry],
    ['a version below 1', { schemaVersion: 0 }, registry],
    ['no version', {}, registry],
    ['an array', [], registry],
    ['null', null, registry],
  ])('rejects %s', (_label, data, reg) => {
    expect(runMigrations(data, 3, reg as MigrationRegistry)).toBeNull();
  });

  it('rejects when a migration throws or returns a non-object', () => {
    expect(runMigrations({ schemaVersion: 1 }, 2, { 1: () => { throw new Error('boom'); } })).toBeNull();
    expect(runMigrations({ schemaVersion: 1 }, 2, { 1: () => null as never })).toBeNull();
  });
});

describe('migrateDocument', () => {
  it('upgrades an older document through an injected registry and validates the result', () => {
    const { schemaVersion: _version, ...rest } = createEmptyDocument();
    const old = { ...rest, schemaVersion: SCHEMA_VERSION - 1, legacyTitle: 'dropped by the migration' };
    const registry: MigrationRegistry = {
      [SCHEMA_VERSION - 1]: ({ legacyTitle: _legacy, ...doc }) => doc,
    };

    const migrated = migrateDocument(old, registry);
    expect(migrated).not.toBeNull();
    expect(migrated?.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated).not.toHaveProperty('legacyTitle');
  });

  it('rejects an upgraded document that still fails schema validation', () => {
    const old = { ...createEmptyDocument(), schemaVersion: SCHEMA_VERSION - 1 };
    const breaking: MigrationRegistry = { [SCHEMA_VERSION - 1]: (doc) => ({ ...doc, tokens: {} }) };
    expect(migrateDocument(old, breaking)).toBeNull();
  });

  it('rejects versions with no chain to the current one', () => {
    expect(migrateDocument({ ...createEmptyDocument(), schemaVersion: 2 })).toBeNull();
    expect(parseDocument(JSON.stringify({ ...createEmptyDocument(), schemaVersion: SCHEMA_VERSION + 1 }))).toBeNull();
  });
});

describe('version 3 to 4: posts and projects hold their own text', () => {
  const v3 = (content?: unknown) => ({ ...createEmptyDocument(), schemaVersion: 3, ...(content === undefined ? {} : { content }) });

  it('upgrades a version 3 document without content unchanged', () => {
    const migrated = migrateDocument(v3());
    expect(migrated).toEqual(createEmptyDocument());
  });

  it('gives every post and project an empty body and keeps the rest', () => {
    const migrated = migrateDocument(v3({
      posts: [{ id: 'hello', route: '/blog/hello', title: 'Hello', excerpt: 'Hi', tags: ['a'], publishedAt: '2024-05-01T10:00:00Z' }],
      projects: [{ id: 'p', route: '/work/p', title: 'P' }],
    }));
    expect(migrated?.content).toEqual({
      posts: [{ id: 'hello', route: '/blog/hello', title: 'Hello', excerpt: 'Hi', tags: ['a'], publishedAt: '2024-05-01T10:00:00Z', body: '' }],
      projects: [{ id: 'p', route: '/work/p', title: 'P', body: '' }],
    });
  });

  it('still rejects a version 3 document whose content was invalid', () => {
    expect(migrateDocument(v3({ posts: [{ id: 'x', route: 'no-slash', title: 'X' }], projects: [] }))).toBeNull();
  });
});

describe('version 4 to 5: assets can list responsive variants', () => {
  const variant = {
    url: 'https://assets.example.com/files/hero-640w.0123456789ab.avif',
    file: 'hero-640w.0123456789ab.avif',
    mimeType: 'image/avif',
    width: 640,
    height: 427,
    bytes: 31_607,
  };
  const asset = {
    id: 'img-0123456789abcdef',
    type: 'image',
    url: 'https://assets.example.com/files/hero-640w.0123456789ab.jpg',
    hash: 'sha256:00',
    mimeType: 'image/jpeg',
  };

  it('keeps a version 4 document and its assets as they are', () => {
    const v4 = { ...createEmptyDocument(), schemaVersion: 4, assets: { [asset.id]: asset } };
    expect(migrateDocument(v4)).toEqual({ ...createEmptyDocument(), assets: { [asset.id]: asset } });
  });

  it('accepts an asset with variants, as the asset pipeline writes it', () => {
    const doc = { ...createEmptyDocument(), assets: { [asset.id]: { ...asset, width: 3000, height: 2000, variants: [variant] } } };
    expect(migrateDocument(doc)).not.toBeNull();
  });

  it.each([
    ['a file name with a path', { ...variant, file: '../hero-640w.0123456789ab.avif' }],
    ['an unknown image type', { ...variant, mimeType: 'image/svg+xml' }],
    ['a zero width', { ...variant, width: 0 }],
    ['a relative URL', { ...variant, url: '/files/x.avif' }],
  ])('rejects a variant with %s', (_label, bad) => {
    const doc = { ...createEmptyDocument(), assets: { [asset.id]: { ...asset, variants: [bad] } } };
    expect(migrateDocument(doc)).toBeNull();
  });
});

describe('version 5 to 6: optional radius and shadow tokens', () => {
  const { radii: _radii, shadows: _shadows, ...v5Tokens } = createEmptyDocument().tokens;

  it('keeps a version 5 document as it is, without adding the new groups', () => {
    const v5 = { ...createEmptyDocument(), schemaVersion: 5, tokens: v5Tokens };
    const migrated = migrateDocument(v5);
    expect(migrated).toEqual({ ...createEmptyDocument(), tokens: v5Tokens });
    expect(migrated?.tokens.radii).toBeUndefined();
  });

  it('accepts the new groups and rejects malformed ones', () => {
    expect(migrateDocument(createEmptyDocument())?.tokens.radii).toEqual({ sm: 4, md: 8, lg: 16, full: 9999 });
    const base = createEmptyDocument();
    expect(migrateDocument({ ...base, tokens: { ...base.tokens, radii: { sm: 4, md: 8, lg: 16 } } })).toBeNull();
    expect(migrateDocument({ ...base, tokens: { ...base.tokens, radii: { ...base.tokens.radii, md: -1 } } })).toBeNull();
    expect(migrateDocument({ ...base, tokens: { ...base.tokens, shadows: { ...base.tokens.shadows, md: '' } } })).toBeNull();
    expect(migrateDocument({ ...base, tokens: { ...base.tokens, shadows: { ...base.tokens.shadows, xl: '0 0 1px red' } } })).toBeNull();
  });
});

describe('version 6 to 7: nodes can play timelines', () => {
  const node = { id: 'title', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hi' } };
  const timeline = { id: 'fade-in', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 400 };
  const v6 = () => ({
    ...createEmptyDocument(),
    schemaVersion: 6,
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    nodes: { title: node },
    animations: { 'fade-in': timeline },
  });

  it('keeps a version 6 document, timelines included, as it is', () => {
    const { schemaVersion: _version, ...rest } = v6();
    expect(migrateDocument(v6())).toEqual({ ...rest, schemaVersion: SCHEMA_VERSION });
  });

  it('accepts a node that plays a timeline and rejects a malformed reference', () => {
    const withAnimations = (animations: unknown) => ({ ...v6(), schemaVersion: SCHEMA_VERSION, nodes: { title: { ...node, animations } } });
    expect(migrateDocument(withAnimations([{ timelineId: 'fade-in', trigger: 'in-view' }]))).not.toBeNull();
    expect(migrateDocument(withAnimations([{ timelineId: 'fade-in', trigger: 'scroll' }]))).toBeNull();
  });
});

describe('version 7 to 8: vector shapes are checked', () => {
  const rect = { id: 'r', type: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#111' };
  const v7 = (properties: unknown) => ({
    ...createEmptyDocument(),
    schemaVersion: 7,
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    nodes: {
      logo: { id: 'logo', type: 'vector', parentId: 'home', order: 0, properties },
      title: { id: 'title', type: 'heading', parentId: 'home', order: 1, properties: { text: 'Hi', viewBox: 'free' } },
    },
  });

  it('keeps valid shapes, the viewBox and the label as they are', () => {
    const properties = { label: 'Logo', viewBox: '0 0 10 10', shapes: [rect], color: 'kept' };
    expect(migrateDocument(v7(properties))?.nodes.logo.properties).toEqual(properties);
  });

  it('drops the shapes the renderer skipped, and an invalid viewBox and label', () => {
    const migrated = migrateDocument(v7({
      label: 42,
      viewBox: '0 0 <script>',
      shapes: [rect, 'not a shape', { ...rect, id: 'w', width: -5 }, { id: 'p', type: 'path', d: 'M0 0 url(x)' }, { ...rect, id: 'x', onclick: 'x' }],
    }));
    expect(migrated?.nodes.logo.properties).toEqual({ shapes: [rect] });
    expect(migrated?.nodes.title.properties).toEqual({ text: 'Hi', viewBox: 'free' });
  });

  it('drops shapes that are not a list and keeps at most 2000', () => {
    expect(migrateDocument(v7({ shapes: 'none' }))?.nodes.logo.properties).toEqual({});
    const many = Array.from({ length: 2001 }, (_, i) => ({ ...rect, id: `r${i}` }));
    expect((migrateDocument(v7({ shapes: many }))?.nodes.logo.properties?.shapes as unknown[]).length).toBe(2000);
  });

  it('accepts the new shape fields in a version 8 document', () => {
    const shape = { ...rect, rotation: 30, name: 'Box', fillRule: 'evenodd', strokeLinecap: 'square', strokeLinejoin: 'round' };
    const doc = { ...v7({ shapes: [shape] }), schemaVersion: SCHEMA_VERSION };
    expect(migrateDocument(doc)?.nodes.logo.properties?.shapes).toEqual([shape]);
    expect(migrateDocument({ ...v7({ shapes: [{ ...shape, fillRule: 'odd' }] }), schemaVersion: SCHEMA_VERSION })).toBeNull();
  });
});

describe('version 9 to 10: sequences, cross-node triggers, focus, click and scroll', () => {
  const title = { id: 'title', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hi' } };
  const timeline = { id: 'fade-in', type: 'fade', keyframes: [{ time: 0, properties: {} }], duration: 400 };
  const plays = [
    { timelineId: 'fade-in', trigger: 'load' },
    { timelineId: 'fade-in', trigger: 'hover', iterations: 2 },
    { timelineId: 'fade-in', trigger: 'in-view' },
  ];
  const v9 = (version = 9) => ({
    ...createEmptyDocument(),
    schemaVersion: version,
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    nodes: { title: { ...title, animations: plays } },
    animations: { 'fade-in': timeline },
  });

  it('keeps a version 9 document with load, hover and in-view plays as it is, but for the version', () => {
    const { schemaVersion: _version, ...rest } = v9();
    expect(migrateDocument(v9())).toEqual({ ...rest, schemaVersion: SCHEMA_VERSION });
  });
});

describe('version 10 to 11', () => {
  const v10 = (layouts: Record<string, unknown>, version = 10) => ({
    ...createEmptyDocument(),
    schemaVersion: version,
    pages: Object.fromEntries(
      Object.entries(layouts).map(([id, layout]) => [id, { id, route: `/${id}`, title: id, ...(layout === undefined ? {} : { layout }) }]),
    ),
  });

  it('drops a page layout other than site or bare, which nothing ever read, and keeps the rest', () => {
    const migrated = migrateDocument(v10({ wide: 'wide', odd: 3, bare: 'bare', site: 'site', none: undefined }));
    expect(migrated?.pages).toEqual(v10({ wide: undefined, odd: undefined, bare: 'bare', site: 'site', none: undefined }).pages);
    expect(migrated?.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('drops a top-level site, an unknown key at version 10 that loading dropped, whatever it holds', () => {
    for (const site of [{ name: 'X', header: {}, nav: [{ label: 'Home', page: 'home' }] }, 'junk']) {
      const migrated = migrateDocument({ ...v10({ home: undefined }), site });
      expect(migrated).not.toBeNull();
      expect(migrated).not.toHaveProperty('site');
    }
    // A version 11 document keeps its own.
    expect(runMigrations({ schemaVersion: 11, site: { name: 'X' } }, 11)).toEqual({ schemaVersion: 11, site: { name: 'X' } });
  });

  it('leaves a document without a pages map to the validator', () => {
    expect(runMigrations({ schemaVersion: 10, pages: 'none', site: 'junk' }, 11)).toEqual({ schemaVersion: 11, pages: 'none' });
  });

});

describe('version 11 to 12', () => {
  const v11 = (pages: Record<string, Record<string, unknown>>, version = 11) => ({
    ...createEmptyDocument(),
    schemaVersion: version,
    pages: Object.fromEntries(Object.entries(pages).map(([id, extra]) => [id, { id, route: `/${id}`, title: id, ...extra }])),
  });

  it('keeps a version 11 document with a site, covers and asset images as it is, but for the version', () => {
    const doc = {
      ...v11({ home: { layout: 'bare', description: 'Hi' } }),
      site: { name: 'Fern', nav: [{ label: 'Home', page: 'home' }], header: {} },
      content: {
        posts: [{ id: 'p', route: '/blog/p', title: 'P', body: '![A fern](asset:img-1)', coverImage: { url: 'https://example.com/a.jpg', alt: '' } }],
        projects: [],
      },
    };
    const { schemaVersion: _version, ...rest } = doc;
    expect(migrateDocument(doc)).toEqual({ ...rest, schemaVersion: SCHEMA_VERSION });
  });

  it('drops a page image, an extra field nothing read at version 11, whatever it holds', () => {
    const migrated = migrateDocument(v11({ a: { image: 'img-1' }, b: { image: 3 }, c: {} }));
    expect(migrated?.pages).toEqual(v11({ a: {}, b: {}, c: {} }).pages);
    // A version 12 document keeps its own.
    const v12 = v11({ a: { image: 'img-1' } }, 12);
    expect(runMigrations(v12, 12)).toEqual(v12);
  });

  it('leaves a document without a pages map to the validator', () => {
    expect(runMigrations({ schemaVersion: 11, pages: 'none' }, 12)).toEqual({ schemaVersion: 12, pages: 'none' });
  });

  it('runs a version 3 document through the whole chain', () => {
    expect(migrateDocument(v11({ home: { layout: 'wide', image: 'x' } }, 3))).toEqual(v11({ home: {} }, SCHEMA_VERSION));
  });

  it('refuses a version newer than the current one', () => {
    expect(migrateDocument(v11({}, SCHEMA_VERSION + 1))).toBeNull();
  });
});

describe('version 12 to 13', () => {
  it('keeps a version 12 document as it is, but for the version', () => {
    const doc = { ...createEmptyDocument(), schemaVersion: 12, nodes: { t: { id: 't', type: 'text', parentId: null, properties: { text: 'Hi' } } } };
    const { schemaVersion: _version, ...rest } = doc;
    expect(migrateDocument(doc)).toEqual({ ...rest, schemaVersion: SCHEMA_VERSION });
  });
});
