/**
 * The parity corpus in website/testdata/documents: the editor's checks must
 * give the answer each file expects, and pb-api's Go validator
 * (services/platform/internal/docschema) is held to the same files. A
 * document one accepts and the other refuses could be saved but not stored,
 * or stored but not opened.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isCssColor } from '@portfolio-blog/schema-ts';
import { getDocumentErrors, SCHEMA_VERSION } from './index';

const corpus = fileURLToPath(new URL('../../../testdata/documents', import.meta.url));

interface Expectation {
  code: 'invalid-document' | 'unsupported-schema-version';
  /**
   * The exact issue paths: for documents refused by the checks beyond the schema, and by a schema keyword whose path
   * both validators give alike (a type, a length). Empty otherwise.
   */
  paths: string[];
}

const expected = JSON.parse(readFileSync(join(corpus, 'expected.json'), 'utf8')) as Record<string, Expectation>;
const read = (dir: string, file: string): unknown => JSON.parse(readFileSync(join(corpus, dir, file), 'utf8'));
const files = (dir: string) => readdirSync(join(corpus, dir)).filter((file) => file.endsWith('.json')).sort();

/** The error code pb-api answers with, from the editor's view of the same document. */
function code(doc: unknown): 'ok' | Expectation['code'] {
  if (getDocumentErrors(doc).length === 0) return 'ok';
  const isObject = !!doc && typeof doc === 'object' && !Array.isArray(doc);
  return isObject && (doc as { schemaVersion?: unknown }).schemaVersion !== SCHEMA_VERSION
    ? 'unsupported-schema-version'
    : 'invalid-document';
}

describe('document parity corpus', () => {
  it.each(files('valid'))('accepts valid/%s', (file) => {
    expect(getDocumentErrors(read('valid', file))).toEqual([]);
  });

  it.each(files('invalid'))('refuses invalid/%s as expected', (file) => {
    const want = expected[file];
    expect(want, `expected.json has no entry for ${file}`).toBeDefined();
    const doc = read('invalid', file);
    expect(code(doc)).toBe(want.code);
    if (want.paths.length > 0) {
      expect(getDocumentErrors(doc).map((issue) => issue.path).sort()).toEqual([...want.paths].sort());
    }
  });

  it('has an expectation for every refused document and nothing else', () => {
    expect(Object.keys(expected).sort()).toEqual(files('invalid'));
  });
});

describe('color format vectors', () => {
  const vectors = JSON.parse(readFileSync(join(corpus, 'colors.json'), 'utf8')) as { valid: string[]; invalid: string[] };
  it.each(vectors.valid)('accepts %j', (color) => expect(isCssColor(color)).toBe(true));
  it.each(vectors.invalid)('refuses %j', (color) => expect(isCssColor(color)).toBe(false));
});
