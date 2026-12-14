import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Helpers that live in `@portfolio-blog/document/helpers`; a copy here would drift from it. */
const SHARED = ['isRecord', 'trimTrailingSlashes', 'isLinkBlock', 'LISTING_FIELD', 'isPublishedItem', 'isPublished', 'publishedTime', 'ASSET_ID', 'isLocalUrl'];

const SRC = new URL('./', import.meta.url);
const sources = readdirSync(SRC).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));

describe('renderer sources', () => {
  it.each(sources)('%s defines none of the shared document helpers', (file) => {
    const source = readFileSync(new URL(file, SRC), 'utf8');
    const defined = SHARED.filter((name) => new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`).test(source));
    expect(defined).toEqual([]);
  });
});
