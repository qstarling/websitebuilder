import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as helpers from '../helpers';

const SRC = new URL('../', import.meta.url);

/** The value imports of a source file (type-only ones are erased), as written. */
function valueImports(file: string): string[] {
  const source = readFileSync(new URL(file, SRC), 'utf8');
  return [...source.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((match) => match[1]!);
}

/** Every file `helpers.ts` loads, and every package it imports, following relative imports. */
function importGraph(): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = ['helpers.ts'];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of valueImports(file)) {
      if (spec.startsWith('./')) queue.push(spec.slice(2).replace(/\.js$/, '.ts'));
      else packages.add(spec);
    }
  }
  return { files, packages };
}

describe('@portfolio-blog/document/helpers', () => {
  it('never loads the schema validator, the migrations or ajv', () => {
    const { files, packages } = importGraph();
    expect([...files].sort()).toEqual(['assets.ts', 'content.ts', 'helpers.ts', 'ids.ts', 'nodes.ts', 'records.ts', 'site-edits.ts', 'site.ts']);
    expect([...packages]).toEqual([]);
  });

  it('exports the pure helpers', () => {
    expect(Object.keys(helpers)).toEqual(expect.arrayContaining(['isRecord', 'own', 'isLinkBlock', 'slugify', 'isPublished', 'getSite', 'createUniqueId', 'referencedAssetIds']));
  });
});
