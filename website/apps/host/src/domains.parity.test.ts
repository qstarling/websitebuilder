import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isDomainName } from './names.js';

/**
 * pb-api normalises a domain (Go, `internal/domains.Normalize`) before anyone can verify it; pb-host receives the
 * A-labels in its domain map and checks them again. pb-host must never accept a name pb-api refuses: every name
 * pb-api accepts passes here, and every refused input that is already ASCII fails here too.
 */
const cases: { input: string; ascii: string | null; reason: string }[] = JSON.parse(
  readFileSync(new URL('../../../testdata/domains/cases.json', import.meta.url), 'utf8'),
);
const isAscii = (value: string) => /^[\x20-\x7e]*$/.test(value);

describe('domain names', () => {
  it('has the shared corpus', () => expect(cases.length).toBeGreaterThan(50));

  it.each(cases.filter((c) => c.ascii !== null))('accepts what pb-api accepts: $reason', ({ ascii }) => {
    expect(isDomainName(ascii)).toBe(true);
  });

  it.each(cases.filter((c) => c.ascii === null && isAscii(c.input)))('refuses what pb-api refuses: $reason', ({ input }) => {
    expect(isDomainName(input)).toBe(false);
  });
});
