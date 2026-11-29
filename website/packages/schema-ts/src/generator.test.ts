import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SCHEMA_DIR, checkGenerated, generate } from './generator.js';
import { SCHEMA_REGISTRY } from './registry.js';

describe('schema generator', () => {
  it('has committed generated files that match the JSON schemas (drift guard)', async () => {
    // If this fails, run: pnpm --filter @portfolio-blog/schema-ts generate
    expect(await checkGenerated()).toEqual([]);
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
    expect(schemas).toContain('export const SCHEMA_VERSION = 8 as const;');
  });
});
