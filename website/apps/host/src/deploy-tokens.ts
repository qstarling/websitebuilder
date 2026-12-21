/**
 * Deploy tokens: short-lived tokens pb-api signs for one user, one site and some actions (read, deploy, promote).
 * The host checks them with pb-api's public keys alone, so it never calls pb-api.
 *
 *     pbdt1.<base64url(payload JSON)>.<base64url(Ed25519 signature of "pbdt1." + the encoded payload)>
 *
 * The algorithm is fixed by the prefix; there is no header to pick another. The rules (and their order) are those of
 * pb-api's `internal/tokens`, and both run the shared vectors in
 * `website/services/platform/internal/tokens/testdata/vectors.json`.
 */

import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export const TOKEN_PREFIX = 'pbdt1.';
/** The clock difference allowed for `exp` and `nbf`, in seconds. */
export const SKEW_SECONDS = 60;
/** Longer tokens are refused before anything is decoded. */
export const MAX_TOKEN_LENGTH = 4096;
export const HOST_AUDIENCE = 'pb-host';
const ISSUER = 'pb-api';
/** pb-api's own garbage collection: the action of the token it reads and holds the linked files with. */
export const GC_ACTION = 'gc';
/** The sub of a gc token: pb-api itself, never a user. */
export const GC_SUBJECT = ISSUER;

export type DeployAction = 'read' | 'deploy' | 'promote';

/** Why a token was refused: stable, and used as the `reason` label of `pb_host_auth_failures_total`. */
export type TokenReason =
  | 'malformed'
  | 'unknown-key'
  | 'bad-signature'
  | 'wrong-issuer'
  | 'wrong-audience'
  | 'expired'
  | 'not-yet-valid'
  | 'wrong-site'
  | 'not-allowed';

export interface TokenClaims {
  kid: string;
  iss: string;
  aud: string;
  /** The user the token acts for. */
  sub: string;
  site?: string;
  act: string[];
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  rev?: string;
  qb?: number;
}

export class TokenError extends Error {
  constructor(readonly reason: TokenReason) {
    super(`The deploy token was refused: ${reason}.`);
    this.name = 'TokenError';
  }
}

/** The public keys tokens are checked with, by key ID. */
export type DeployKeys = ReadonlyMap<string, KeyObject>;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Unpadded, canonical base64url, or null: what pb-api writes, and nothing else. */
function decodeBase64url(text: string): Buffer | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The kid pb-api gives a public key: the first 16 hex digits of its SHA-256. */
export function keyId(raw: Uint8Array): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/** The entries of a key list: a bare array, or `GET /api/v1/deploy-keys`' `{ "items": [...] }`. */
function keyEntries(text: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The deploy keys are not JSON: expected [{ "kid": "...", "publicKey": "..." }], as pb-api keys generate prints.');
  }
  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.items : undefined;
  if (!Array.isArray(list) || list.length === 0) throw new Error('The deploy keys must be a non-empty JSON array of { kid, publicKey }, or { "items": [...] }.');
  return list;
}

/**
 * Reads the key list pb-api publishes (`pb-api keys generate` or `keys public`, or `GET /api/v1/deploy-keys`):
 * `[{ "kid": "…", "publicKey": "<base64url of the 32-byte Ed25519 key>" }]`, or that list as `{ "items": [...] }`.
 * Each kid must be its key's, so a key pasted under the wrong kid is caught here. Throws a message to show.
 */
export function parseDeployKeys(text: string): DeployKeys {
  const keys = new Map<string, KeyObject>();
  for (const entry of keyEntries(text)) {
    const { kid, publicKey } = (entry ?? {}) as { kid?: unknown; publicKey?: unknown };
    if (typeof kid !== 'string' || kid === '') throw new Error('A deploy key has no kid.');
    const raw = typeof publicKey === 'string' ? decodeBase64url(publicKey) : null;
    if (raw === null || raw.byteLength !== 32) throw new Error(`Deploy key ${kid}: publicKey must be 32 bytes in base64url.`);
    if (keyId(raw) !== kid) throw new Error(`Deploy key ${kid}: the kid of this publicKey is ${keyId(raw)}.`);
    if (keys.has(kid)) throw new Error(`Deploy key ${kid} is listed twice.`);
    keys.set(kid, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey as string }, format: 'jwk' }));
  }
  return keys;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
/** An optional string: absent, null or a string, as Go's decoder takes it. */
const optionalText = (value: unknown): value is string | null | undefined => value === undefined || value === null || typeof value === 'string';

/** The claims of a payload with every required one, of the right type; null when it is malformed. */
function readClaims(payload: unknown): TokenClaims | null {
  if (!isRecord(payload)) return null;
  const { kid, iss, aud, sub, site, act, iat, nbf, exp, jti, rev, qb } = payload;
  if (!isText(kid) || !isText(iss) || !isText(aud) || !isText(sub) || !isText(jti)) return null;
  if (!isTime(iat) || !isTime(nbf) || !isTime(exp)) return null;
  if (!Array.isArray(act) || act.length === 0 || !act.every((value) => typeof value === 'string')) return null;
  if (!optionalText(site) || !optionalText(rev)) return null;
  if (!(qb === undefined || qb === null || (Number.isSafeInteger(qb) && (qb as number) >= 0))) return null;
  return {
    kid, iss, aud, sub, act: act as string[], iat, nbf, exp, jti,
    ...(typeof site === 'string' && site !== '' ? { site } : {}),
    ...(typeof rev === 'string' && rev !== '' ? { rev } : {}),
    ...(typeof qb === 'number' && qb > 0 ? { qb } : {}),
  };
}

/** Base64url and the dots: anything else in a token is refused before it is decoded. */
const TOKEN_CHARS = /^[A-Za-z0-9_.-]*$/;
/**
 * What a payload may hold: printable ASCII but for the backslash and what Go's encoder escapes (<, >, &), so the
 * canonical payload is the same bytes here and in Go.
 */
const PAYLOAD_CHARS = /^[\x20-\x25\x27-\x3b\x3d\x3f-\x5b\x5d-\x7e]*$/;

/**
 * The payload pb-api's signer writes for `claims` (Go's json.Marshal of its Claims): the fields in its order, the
 * optional ones only when set. A token whose payload is anything else is refused, so no verifier reads a payload
 * its own way (Go matches keys in any case, for one).
 */
function canonical(claims: TokenClaims): string {
  const text = JSON.stringify;
  const fields = [
    `"kid":${text(claims.kid)}`, `"iss":${text(claims.iss)}`, `"aud":${text(claims.aud)}`, `"sub":${text(claims.sub)}`,
    ...(claims.site !== undefined ? [`"site":${text(claims.site)}`] : []),
    `"act":${text(claims.act)}`, `"iat":${claims.iat}`, `"nbf":${claims.nbf}`, `"exp":${claims.exp}`, `"jti":${text(claims.jti)}`,
    ...(claims.rev !== undefined ? [`"rev":${text(claims.rev)}`] : []),
    ...(claims.qb !== undefined ? [`"qb":${claims.qb}`] : []),
  ];
  return `{${fields.join(',')}}`;
}

/**
 * Checks a token's format, key, signature, issuer, audience and times, in that order, and returns its claims.
 * `now` is in seconds. Throws a TokenError.
 */
export function verifyToken(token: string, keys: DeployKeys, audience: string, now: number): TokenClaims {
  if (token.length > MAX_TOKEN_LENGTH || !TOKEN_CHARS.test(token) || !token.startsWith(TOKEN_PREFIX)) throw new TokenError('malformed');
  const parts = token.slice(TOKEN_PREFIX.length).split('.');
  if (parts.length !== 2) throw new TokenError('malformed');
  const [encoded, encodedSignature] = parts as [string, string];
  const payload = decodeBase64url(encoded);
  const signature = decodeBase64url(encodedSignature);
  if (payload === null || signature === null || signature.byteLength !== 64) throw new TokenError('malformed');
  const text = payload.toString('latin1');
  if (!PAYLOAD_CHARS.test(text) || !text.startsWith('{')) throw new TokenError('malformed');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TokenError('malformed');
  }
  const claims = readClaims(parsed);
  if (claims === null || canonical(claims) !== text) throw new TokenError('malformed');
  const key = keys.get(claims.kid);
  if (key === undefined) throw new TokenError('unknown-key');
  if (!verify(null, Buffer.from(TOKEN_PREFIX + encoded, 'ascii'), key, signature)) throw new TokenError('bad-signature');
  if (claims.iss !== ISSUER) throw new TokenError('wrong-issuer');
  if (claims.aud !== audience) throw new TokenError('wrong-audience');
  if (now > claims.exp + SKEW_SECONDS) throw new TokenError('expired');
  if (now + SKEW_SECONDS < claims.nbf) throw new TokenError('not-yet-valid');
  return claims;
}

/** Checks that verified claims are for `site` (undefined for none) and allow `action`. Throws a TokenError. */
export function authorizeClaims(claims: TokenClaims, site: string | undefined, action: string): void {
  if ((claims.site ?? '') !== (site ?? '')) throw new TokenError('wrong-site');
  if (!claims.act.includes(action)) throw new TokenError('not-allowed');
}
