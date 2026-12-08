import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SCHEMA_DIR, checkGenerated, forRuntime, generate, writeGenerated } from './generator.js';
import { allSchemas, contentIndexSchema, siteDocumentSchema } from './generated/schemas.js';
import { SCHEMA_REGISTRY } from './registry.js';

/** The annotation keywords anywhere in `schema`, as paths; names under `properties` and the like are not keywords. */
function annotations(schema: unknown, path = ''): string[] {
  if (Array.isArray(schema)) return schema.flatMap((item, i) => annotations(item, `${path}/${i}`));
  if (typeof schema !== 'object' || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) => {
    if (['description', 'title', '$comment', 'examples'].includes(key)) return [`${path}/${key}`];
    if (['const', 'enum', 'default'].includes(key)) return [];
    if (['properties', '$defs', 'definitions', 'patternProperties'].includes(key)) {
      return Object.entries(value as Record<string, unknown>).flatMap(([name, inner]) => annotations(inner, `${path}/${key}/${name}`));
    }
    return annotations(value, `${path}/${key}`);
  });
}

describe('the runtime schemas', () => {
  it('leave out every annotation, so the bundles that validate do not carry the descriptions', () => {
    for (const schema of allSchemas) expect(annotations(schema)).toEqual([]);
  });

  it('keep properties named like annotations, and constants as they are', () => {
    expect(contentIndexSchema.$defs.ContentListing.properties.description).toBeDefined();
    expect(siteDocumentSchema.$defs.Page.properties.title).toBeDefined();
    expect(forRuntime({ const: { description: 'kept' }, enum: [{ title: 'kept' }], description: 'dropped', items: { $comment: 'dropped', type: 'string' } }))
      .toEqual({ const: { description: 'kept' }, enum: [{ title: 'kept' }], items: { type: 'string' } });
  });
});

describe('schema generator', () => {
  it('has committed generated files that match the JSON schemas (drift guard)', async () => {
    // If this fails, run: pnpm --filter @portfolio-blog/schema-ts generate
    expect(await checkGenerated()).toEqual([]);
  });

  it('writes only changed files, through a rename, leaving no temporary files', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'schema-ts-'));
    try {
      expect(await writeGenerated({ outDir })).toHaveLength(2);
      const before = statSync(join(outDir, 'types.ts')).mtimeMs;
      // Up to date: nothing is rewritten, so a concurrent reader never sees a partial file.
      expect(await writeGenerated({ outDir })).toEqual([]);
      expect(statSync(join(outDir, 'types.ts')).mtimeMs).toBe(before);
      writeFileSync(join(outDir, 'schemas.ts'), 'stale');
      expect(await writeGenerated({ outDir })).toEqual([join(outDir, 'schemas.ts')]);
      expect(await checkGenerated({ outDir })).toEqual([]);
      expect(readdirSync(outDir).sort()).toEqual(['schemas.ts', 'types.ts']);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('keeps each schema $id equal to its file name', () => {
    for (const entry of SCHEMA_REGISTRY) {
      const schema = JSON.parse(readFileSync(join(DEFAULT_SCHEMA_DIR, entry.file), 'utf-8'));
      expect(schema.$id, entry.file).toBe(entry.file);
    }
  });

  it('emits every type exactly once and the document version from the schema', async () => {
    const files = await generate();
    const types = files.find((f) => f.path === 'types.ts')!.content;
    const schemas = files.find((f) => f.path === 'schemas.ts')!.content;

    for (const name of ['SiteDocument', 'ThemeTokens', 'ContentIndex', 'ContentItem', 'ContentListing', 'Node', 'Page', 'VectorProperties', 'VectorShape', 'AssetRef', 'AssetVariant']) {
      const declarations = types.match(new RegExp(`export (?:interface|type) ${name}\\b`, 'g')) ?? [];
      expect(declarations, name).toHaveLength(1);
    }
    expect(schemas).toContain('export const SCHEMA_VERSION = 11 as const;');
  });
});
