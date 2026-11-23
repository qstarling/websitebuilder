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
