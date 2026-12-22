/**
 * Locks and their envelopes. A lock's header (everything but the ciphertext) is public; the key comes from the line
 * the visitor plays (see kdf.ts), and only AES-GCM's authentication tells a right line from a wrong one: the page holds
 * no solution and no other check.
 *
 *   AD = UTF-8(JSON [v, game, mode, start | null, secret, kdf.alg, kdf.iter, salt, plies]) ‖ LP(blockId) ‖ LP("content")
 *
 * so changing any header field, or moving the envelope to another block, makes it undecryptable instead of quietly
 * weakening it. The plaintext is the JSON `{"v":1,"markdown":…,"pad":"  …"}`, padded with spaces to 1 KiB or the next
 * power of two, so the ciphertext's length gives away only that bucket.
 */
import type { LockEnvelope } from '@portfolio-blog/schema-ts';
import { concat, fromBase64Url, lengthPrefixed, toBase64Url, utf8 } from './bytes.js';
import { LockError } from './errors.js';
import { contentKey, deriveSeed, kdfInput } from './kdf.js';
import { GAMES, loadRules, type Game, type Mode } from './rules/index.js';

export type { LockEnvelope };
export type LockHeader = Omit<LockEnvelope, 'content'>;

/** PBKDF2 iteration counts: the default, the stronger choice, and the bounds the schema allows. */
export const ITERATIONS = { default: 300_000, strong: 1_000_000, min: 100_000, max: 5_000_000 } as const;

/** The largest padded plaintext, 256 KiB, and its ciphertext and tag in base64url. */
const MAX_PLAINTEXT = 256 * 1024;
const MAX_CT = Math.ceil(((MAX_PLAINTEXT + 16) * 4) / 3);
const MIN_BUCKET = 1024;
/** The schema's bounds on the other fields: a page or editor may be handed an envelope no schema has checked. */
export const MAX_PLIES = 80;
export const MAX_START = 120;
const SALT = /^[A-Za-z0-9_-]{22}$/;
const IV = /^[A-Za-z0-9_-]{16}$/;

/** A derived content key and what it is bound to. The key cannot be exported. */
export interface LockKey {
  readonly header: LockHeader;
  readonly blockId: string;
  readonly key: CryptoKey;
}

/** What a visitor, or the owner replaying the line, supplies. */
export interface Attempt {
  /** The node id of the locked block. */
  readonly blockId: string;
  /**
   * The position set up before the first move: required in hidden-start mode, left out in recall mode. In chess only
   * its placement and side to move count (see `GameRules.setup`).
   */
  readonly start?: string;
  readonly moves: readonly string[];
  readonly passphrase?: string;
}

/** A new lock: the owner's line, from which the header is made. */
export interface LockSpec extends Attempt {
  readonly game: Game;
  readonly mode: Mode;
  /** The start position, in both modes. */
  readonly start: string;
  readonly iterations?: number;
}

/**
 * Replays `moves` from `start` (in hidden-start mode, the position set up: see `GameRules.setup`), returning the
 * canonical start; throws unless every move is legal.
 */
async function replay(game: Game, mode: Mode, start: string, moves: readonly string[]): Promise<string> {
  const rules = await loadRules(game);
  const position = mode === 'hidden-start' ? rules.setup(start) : rules.parse(start);
  moves.reduce((current, move) => rules.play(current, move), position);
  return rules.format(position);
}

/** Only the header's own fields, so a whole envelope can be passed as its header. */
const headerOf = ({ v, game, mode, start, secret, kdf, salt, plies }: LockHeader): LockHeader =>
  ({ v, game, mode, ...(start === undefined ? {} : { start }), secret, kdf: { alg: kdf.alg, iter: kdf.iter }, salt, plies });

/**
 * Refuses a header outside the format before anything is derived from it, so an envelope that no schema checked
 * cannot ask for an unbounded key derivation. A page checks it before it shows a board.
 */
export function checkHeader(header: LockHeader): void {
  const { v, game, mode, start, secret, kdf, salt, plies } = header as Partial<Record<keyof LockHeader, unknown>> & { kdf?: { alg?: unknown; iter?: unknown } };
  if (v !== 1 || kdf?.alg !== 'PBKDF2-SHA256' || !GAMES.includes(game as Game) || (mode !== 'recall' && mode !== 'hidden-start') || (secret !== 'none' && secret !== 'passphrase')) {
    throw new LockError('unsupported', 'This lock was made by a newer version.');
  }
  const iter = kdf.iter;
  if (typeof iter !== 'number' || !Number.isInteger(iter) || iter < ITERATIONS.min || iter > ITERATIONS.max) {
    throw new LockError('invalid-input', `The iteration count must be a whole number from ${ITERATIONS.min} to ${ITERATIONS.max}.`);
  }
  if (typeof plies !== 'number' || !Number.isInteger(plies) || plies < (mode === 'recall' ? 1 : 0) || plies > MAX_PLIES) {
    throw new LockError('wrong-length', `A line has ${mode === 'recall' ? 1 : 0} to ${MAX_PLIES} moves.`);
  }
  const startOk = mode === 'recall' ? typeof start === 'string' && start.length > 0 && start.length <= MAX_START : start === undefined;
  if (!startOk || typeof salt !== 'string' || !SALT.test(salt)) throw new LockError('invalid-input', 'The lock is not in the format this version knows.');
}

/** The key for an existing lock's header (or envelope), from a visitor's attempt or the owner's replay. */
export async function unlockKey(lockHeader: LockHeader, attempt: Attempt): Promise<LockKey> {
  checkHeader(lockHeader);
  const header = headerOf(lockHeader);
  if (attempt.blockId === '') throw new LockError('invalid-input', 'A lock needs its block id.');
  const start = header.mode === 'recall' ? header.start : attempt.start;
  if (start === undefined || (header.mode === 'recall' && attempt.start !== undefined)) {
    throw new LockError('invalid-input', header.mode === 'recall' ? 'A recall lock has its start position.' : 'A hidden-start lock needs the position set up.');
  }
  if (attempt.moves.length !== header.plies) throw new LockError('wrong-length', `The line has ${header.plies} moves.`);
  if ((header.secret === 'passphrase') !== (attempt.passphrase !== undefined) || attempt.passphrase === '') {
    throw new LockError('passphrase', header.secret === 'passphrase' ? 'This lock needs its passphrase.' : 'This lock has no passphrase.');
  }
  const canonicalStart = await replay(header.game, header.mode, start, attempt.moves);
  const input = kdfInput({ game: header.game, mode: header.mode, start: canonicalStart, blockId: attempt.blockId, moves: attempt.moves, passphrase: attempt.passphrase });
  const seed = await deriveSeed(input, fromBase64Url(header.salt), header.kdf.iter);
  return { header, blockId: attempt.blockId, key: await contentKey(seed) };
}

/** A new lock with `salt`; `createLock` draws a fresh one. */
export async function lockWith(spec: LockSpec, salt: Uint8Array): Promise<LockKey> {
  const { game, mode, iterations = ITERATIONS.default, ...attempt } = spec;
  const start = await replay(game, mode, attempt.start, attempt.moves);
  const header: LockHeader = {
    v: 1,
    game,
    mode,
    ...(mode === 'recall' ? { start } : {}),
    secret: attempt.passphrase === undefined ? 'none' : 'passphrase',
    kdf: { alg: 'PBKDF2-SHA256', iter: iterations },
    salt: toBase64Url(salt),
    plies: attempt.moves.length,
  };
  return unlockKey(header, mode === 'recall' ? { ...attempt, start: undefined } : attempt);
}

/** A new lock from the owner's line, with a fresh random salt. */
export const createLock = (spec: LockSpec): Promise<LockKey> => lockWith(spec, crypto.getRandomValues(new Uint8Array(16)));

function additionalData(header: LockHeader, blockId: string): Uint8Array<ArrayBuffer> {
  const { v, game, mode, start, secret, kdf, salt, plies } = header;
  return concat(utf8(JSON.stringify([v, game, mode, start ?? null, secret, kdf.alg, kdf.iter, salt, plies])), lengthPrefixed([blockId, 'content']));
}

function padded(markdown: string): Uint8Array<ArrayBuffer> {
  const length = utf8(JSON.stringify({ v: 1, markdown, pad: '' })).length;
  const bucket = Math.max(MIN_BUCKET, 2 ** Math.ceil(Math.log2(length)));
  if (bucket > MAX_PLAINTEXT) throw new LockError('too-large', 'The locked text is longer than 256 KiB.');
  return utf8(JSON.stringify({ v: 1, markdown, pad: ' '.repeat(bucket - length) }));
}

/** Seals `markdown` under `lock` with `iv`; `sealContent` draws a fresh one. Never reuse an IV with one key. */
export async function sealWith(lock: LockKey, markdown: string, iv: Uint8Array<ArrayBuffer>): Promise<LockEnvelope> {
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additionalData(lock.header, lock.blockId) }, lock.key, padded(markdown));
  return { ...lock.header, content: { iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) } };
}

/** The envelope holding `markdown`, under a fresh IV. Re-sealing after an edit keeps the lock's salt and key. */
export const sealContent = (lock: LockKey, markdown: string): Promise<LockEnvelope> => sealWith(lock, markdown, crypto.getRandomValues(new Uint8Array(12)));

/** The Markdown in `envelope`, or a `LockError` ('wrong-solution') if `lock` does not open it. */
export async function openContent(envelope: LockEnvelope, lock: LockKey): Promise<string> {
  const { content, ...header } = envelope;
  checkHeader(header);
  const { iv, ct } = (content ?? {}) as Partial<LockEnvelope['content']>;
  if (typeof iv !== 'string' || !IV.test(iv) || typeof ct !== 'string' || ct.length > MAX_CT) throw new LockError('invalid-input', 'The locked content is not in the format this version knows.');
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: additionalData(header, lock.blockId) }, lock.key, fromBase64Url(ct));
  } catch {
    throw new LockError('wrong-solution', 'That did not unlock it.');
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
  } catch {
    // Not UTF-8 JSON: refused below.
  }
  if (typeof body !== 'object' || body === null || (body as { v?: unknown }).v !== 1 || typeof (body as { markdown?: unknown }).markdown !== 'string') {
    throw new LockError('unsupported', 'The locked content has a format this version does not know.');
  }
  return (body as { markdown: string }).markdown;
}

/** Derives the key from a visitor's attempt and opens `envelope` with it. */
export const unlock = async (envelope: LockEnvelope, attempt: Attempt): Promise<string> => openContent(envelope, await unlockKey(envelope, attempt));
