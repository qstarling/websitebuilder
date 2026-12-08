import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { migrateDocument } from '@portfolio-blog/document';
import { needsSceneRuntime, publishSite, type PublishOptions, type PublishedFile } from './index.js';

/**
 * Load-only invariance: the documents in `test/golden/` (saved before a format change) are migrated to the current
 * version and published, and every file must hash as recorded in `test/v10-output.json`. The record was made at the
 * last version-10 commit by `scripts/w7-golden.mjs`, which runs this file with `W7_GOLDEN=write`.
 */
const GOLDEN = new URL('./test/golden/', import.meta.url);
const OUTPUT = new URL('./test/v10-output.json', import.meta.url);

/** Stand-ins for the scene runtime's files, as in scenes.test.ts. */
const RUNTIME: PublishedFile[] = [
  { path: 'assets/scene-boot.0123456789ab.js', content: 'boot', contentType: 'text/javascript; charset=utf-8' },
  { path: 'assets/scene-viewer.0123456789ac.js', content: 'viewer', contentType: 'text/javascript; charset=utf-8' },
  { path: 'assets/scene-interaction.0123456789ad.wasm', content: new Uint8Array([0, 97, 115, 109]), contentType: 'application/wasm' },
];

const VARIANTS: Record<string, PublishOptions> = {
  local: { now: '2025-06-01T00:00:00Z', bundleAssets: true },
  site: { now: '2025-06-01T00:00:00Z', bundleAssets: true, siteUrl: 'https://example.com' },
};

const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

/**
 * `{fixture}/{variant}/{path}` -> the SHA-256 of that published file, plus the bundled assets and the warnings, with
 * `change` applied to each saved document before it is migrated.
 */
function outputHashes(change: (saved: Record<string, unknown>) => unknown = (saved) => saved): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const name of readdirSync(GOLDEN).filter((file) => file.endsWith('.json')).sort()) {
    const doc = migrateDocument(change(JSON.parse(readFileSync(new URL(name, GOLDEN), 'utf8'))));
    if (doc === null) throw new Error(`${name} does not migrate`);
    const fixture = name.replace(/\.json$/, '');
    for (const [variant, options] of Object.entries(VARIANTS)) {
      const result = publishSite(doc, { ...options, ...(needsSceneRuntime(doc) ? { sceneRuntime: RUNTIME } : {}) });
      if (!result.ok) throw new Error(`${fixture}/${variant} does not publish`);
      for (const file of result.files) hashes[`${fixture}/${variant}/${file.path}`] = sha256(file.content);
      hashes[`${fixture}/${variant}/@assets`] = sha256(JSON.stringify(result.assets));
      hashes[`${fixture}/${variant}/@warnings`] = sha256(JSON.stringify(result.warnings));
    }
  }
  return hashes;
}

describe('published output of documents saved before the current version', () => {
  it('is unchanged after migrating them', () => {
    const hashes = outputHashes();
    if (process.env.W7_GOLDEN === 'write') writeFileSync(OUTPUT, `${JSON.stringify(hashes, null, 2)}\n`);
    expect(hashes).toEqual(JSON.parse(readFileSync(OUTPUT, 'utf8')));
  });

  it('is unchanged by a top-level site they had, which version 10 dropped as an unknown key', () => {
    const recorded = JSON.parse(readFileSync(OUTPUT, 'utf8'));
    for (const site of [{ name: 'Stray', header: {}, footer: { text: 'x' }, nav: [{ label: 'Home', page: 'home' }] }, 'junk']) {
      expect(outputHashes((saved) => ({ ...saved, site }))).toEqual(recorded);
    }
  });
});
