import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { signToken } from './test/helpers.js';
import { TokenError, authorizeClaims, keyId, parseDeployKeys, verifyToken, type DeployKeys } from './deploy-tokens.js';

interface Vectors {
  now: number;
  skewSeconds: number;
  keys: { kid: string; publicKey: string }[];
  cases: { name: string; token: string; audience: string; site: string; action: string; want: string; sub?: string }[];
  keyLists: { name: string; json: string; want: 'ok' | 'invalid' }[];
}

/** The vectors pb-api's Go tests write, and pb-api, pb-assets and this host all check. */
const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../services/platform/internal/tokens/testdata/vectors.json', import.meta.url)), 'utf8'),
) as Vectors;

describe('the shared token vectors', () => {
  const keys = parseDeployKeys(JSON.stringify(vectors.keys));
  it('are all there', () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(30);
    expect(vectors.skewSeconds).toBe(60);
  });
  it('include two keys, as during a rotation', () => {
    expect(keys.size).toBe(2);
  });
  for (const list of vectors.keyLists) {
    it(`key list: ${list.name}`, () => {
      let got = 'ok';
      try {
        parseDeployKeys(list.json);
      } catch {
        got = 'invalid';
      }
      expect(got).toBe(list.want);
    });
  }
  for (const vector of vectors.cases) {
    it(vector.name, () => {
      let got = 'ok';
      try {
        const claims = verifyToken(vector.token, keys, vector.audience, vectors.now);
        authorizeClaims(claims, vector.site === '' ? undefined : vector.site, vector.action);
        if (vector.sub !== undefined) expect(claims.sub).toBe(vector.sub);
      } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        got = error.reason;
      }
      expect(got).toBe(vector.want);
    });
  }
});

describe('deploy keys', () => {
  it('refuses lists that are not keys', () => {
    const good = Buffer.alloc(32).toString('base64url');
    for (const text of ['nope', '{}', '[]', '[{"publicKey":"x"}]', `[{"kid":"a","publicKey":"AAAA"}]`,
      `[{"kid":"a","publicKey":"${good}"},{"kid":"a","publicKey":"${good}"}]`, `[null]`]) {
      expect(() => parseDeployKeys(text)).toThrow();
    }
  });

  it('checks optional claims\' types', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const kid = keyId(Buffer.from(x, 'base64url'));
    const keys: DeployKeys = parseDeployKeys(JSON.stringify([{ kid, publicKey: x }]));
    const base = { kid, iss: 'pb-api', aud: 'pb-host', sub: 'usr_a', site: 'blog', act: ['deploy'], iat: 100, nbf: 100, exp: 1000, jti: 'j' };
    expect(verifyToken(signToken(privateKey, { ...base, rev: 'rev_1', qb: 7 }), keys, 'pb-host', 200)).toMatchObject({ site: 'blog', rev: 'rev_1', qb: 7 });
    // Only what pb-api's signer writes: no nulls, empty optional claims, unknown fields or characters it never writes.
    for (const bad of [{ rev: 5 }, { qb: -1 }, { qb: 1.5 }, { act: [1] }, { site: false }, { iat: 0 }, { rev: null }, { qb: null },
      { site: '' }, { qb: 0 }, { extra: 1 }, { sub: 'usr_<a>' }, { sub: 'usr_\u00e9' }]) {
      expect(() => verifyToken(signToken(privateKey, { ...base, ...bad }), keys, 'pb-host', 200)).toThrow('malformed');
    }
  });
});
