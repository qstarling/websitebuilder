import { readFileSync } from 'node:fs';
import { createValidator } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from './bytes';
import {
  createLock, ITERATIONS, lockWith, openContent, sealContent, sealWith, unlock, unlockKey,
  type LockEnvelope, type LockHeader, type LockSpec,
} from './envelope';
import { contentKey, deriveSeed, kdfInput } from './kdf';
import { loadRules, type Game } from './rules/index';

interface Vector extends LockSpec {
  name: string;
  iterations: number;
  salt: string;
  iv: string;
  markdown: string;
  expected: { kdfInput: string; seed: string; contentKey: string; additionalData: string; plaintextLength: number; iv: string; ct: string };
}

const { vectors } = JSON.parse(readFileSync(new URL('../test/vectors.json', import.meta.url), 'utf8')) as { vectors: Vector[] };
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
const validator = createValidator();

const header = (vector: Vector): LockHeader => ({
  v: 1,
  game: vector.game,
  mode: vector.mode,
  ...(vector.mode === 'recall' ? { start: vector.start } : {}),
  secret: vector.passphrase === undefined ? 'none' : 'passphrase',
  kdf: { alg: 'PBKDF2-SHA256', iter: vector.iterations },
  salt: toBase64Url(bytes(vector.salt)),
  plies: vector.moves.length,
});
const attempt = (vector: Vector) => ({
  blockId: vector.blockId,
  moves: vector.moves,
  passphrase: vector.passphrase,
  start: vector.mode === 'recall' ? undefined : vector.start,
});
const refuses = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ name: 'LockError', code });

describe('test vectors', () => {
  it.each(vectors)('derives and seals $name byte for byte', async (vector) => {
    const input = kdfInput(vector);
    expect(hex(input)).toBe(vector.expected.kdfInput);
    const seed = await deriveSeed(input, bytes(vector.salt), vector.iterations);
    expect(hex(seed)).toBe(vector.expected.seed);
    const key = { header: header(vector), blockId: vector.blockId, key: await contentKey(seed) };
    const sealed = await sealWith(key, vector.markdown, bytes(vector.iv));
    expect(sealed.content).toEqual({ iv: vector.expected.iv, ct: vector.expected.ct });
    expect(fromBase64Url(sealed.content.ct).length).toBe(vector.expected.plaintextLength + 16);
    // The vectors at 1000 iterations are below what a lock may use, so only the one at the default opens.
    if (vector.iterations < ITERATIONS.min) await refuses(unlock(sealed, attempt(vector)), 'invalid-input');
    else expect(await unlock(sealed, attempt(vector))).toBe(vector.markdown);
  });

  it('makes the same lock through createLock at the default iteration count', async () => {
    const vector = vectors.find((v) => v.iterations === ITERATIONS.default)!;
    const lock = await lockWith(vector, bytes(vector.salt));
    expect(lock.header).toEqual(header(vector));
    expect((await sealWith(lock, vector.markdown, bytes(vector.iv))).content.ct).toBe(vector.expected.ct);
  });
});

/** A random legal line of `plies` moves from `start`, which must not end the game sooner. */
async function randomLine(game: Game, start: string, plies: number): Promise<string[]> {
  const rules = await loadRules(game);
  let position = rules.parse(start);
  const moves: string[] = [];
  while (moves.length < plies) {
    const legal = rules.legalMoves(position);
    if (legal.length === 0) return randomLine(game, start, plies);
    const move = legal[Math.floor(Math.random() * legal.length)];
    moves.push(move);
    position = rules.play(position, move);
  }
  return moves;
}

/** The first legal line from `start` whose prefix is `moves` and whose last move differs from it. */
async function oneMoveOff(game: Game, start: string, moves: readonly string[]): Promise<string[] | null> {
  const rules = await loadRules(game);
  const position = moves.slice(0, -1).reduce((current, move) => rules.play(current, move), rules.parse(start));
  const other = rules.legalMoves(position).find((move) => move !== moves[moves.length - 1]);
  return other === undefined ? null : [...moves.slice(0, -1), other];
}

const FAST = ITERATIONS.min;
const recall = (overrides: Partial<LockSpec> = {}): LockSpec => ({
  game: 'chess', mode: 'recall', blockId: 'b1', start: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  moves: ['e2e4', 'e7e5', 'g1f3'], iterations: FAST, ...overrides,
});

describe('locks', () => {
  it.each([
    ['tictactoe', '.........:x', 3],
    ['checkers', 'B:W21,22,23,24,25,26,27,28,29,30,31,32:B1,2,3,4,5,6,7,8,9,10,11,12', 6],
    ['chess', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 6],
  ] as const)('open a random %s line, and no line one move off it', async (game, start, plies) => {
    // A forced last move (a checkers capture) has no line one move off it, so draw again.
    let moves: string[];
    let other: string[] | null;
    do {
      moves = await randomLine(game, start, plies);
      other = await oneMoveOff(game, start, moves);
    } while (other === null);
    const lock = await createLock({ game, mode: 'recall', blockId: 'n', start, moves, iterations: FAST });
    const envelope = await sealContent(lock, `# ${game}`);
    expect(validator.validateDef(envelope, 'SiteDocument', 'LockEnvelope')).toBe(true);
    expect(await unlock(envelope, { blockId: 'n', moves })).toBe(`# ${game}`);
    await refuses(unlock(envelope, { blockId: 'n', moves: other }), 'wrong-solution');
  });

  it('opens a hidden-start lock only from the position set up, in any spelling', async () => {
    const start = 'B:W27,18,K28,24:B16,12,K22';
    const lock = await createLock({ game: 'checkers', mode: 'hidden-start', blockId: 'n', start, moves: [], iterations: FAST });
    const envelope = await sealContent(lock, 'Set up right.');
    expect(envelope).not.toHaveProperty('start');
    expect(envelope.plies).toBe(0);
    expect(validator.validateDef(envelope, 'SiteDocument', 'LockEnvelope')).toBe(true);
    expect(await unlock(envelope, { blockId: 'n', moves: [], start: 'B:W18,24,27,K28:B12,16,K22' })).toBe('Set up right.');
    await refuses(unlock(envelope, { blockId: 'n', moves: [], start: 'B:W18,24,27,28:B12,16,K22' }), 'wrong-solution');
    await refuses(unlock(envelope, { blockId: 'n', moves: [], start: 'W:W18,24,27,K28:B12,16,K22' }), 'wrong-solution');
    await refuses(unlock(envelope, { blockId: 'n', moves: [] }), 'invalid-input');
    await refuses(unlock(envelope, { blockId: 'n', moves: [], start: 'B:W1:B2' }), 'invalid-position');
  });

  it('keys a hidden-start chess lock on the placement and side to move, whatever counters, castling or en passant', async () => {
    const lock = await createLock({ game: 'chess', mode: 'hidden-start', blockId: 'n', start: 'r3k2r/8/8/8/8/8/8/R3K2R w - - 5 20', moves: ['e1g1'], iterations: FAST });
    const envelope = await sealContent(lock, 'Castled.');
    expect(await unlock(envelope, { blockId: 'n', moves: ['e1g1'], start: 'r3k2r/8/8/8/8/8/8/R3K2R w' })).toBe('Castled.');
    await refuses(unlock(envelope, { blockId: 'n', moves: ['e1g1'], start: 'r3k2r/8/8/8/8/8/8/R3K2R b' }), 'illegal-move');
    // No en-passant square is set up, so the capture it would allow is not a move.
    await refuses(createLock({ game: 'chess', mode: 'hidden-start', blockId: 'n', start: '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2', moves: ['e5d6'], iterations: FAST }), 'illegal-move');
  });

  it('needs the passphrase, after NFKC, and only where there is one', async () => {
    const lock = await createLock(recall({ passphrase: 'ﬁsh' }));
    const envelope = await sealContent(lock, 'x');
    expect(envelope.secret).toBe('passphrase');
    const line = { blockId: 'b1', moves: recall().moves };
    expect(await unlock(envelope, { ...line, passphrase: 'fish' })).toBe('x');
    await refuses(unlock(envelope, { ...line, passphrase: 'Fish' }), 'wrong-solution');
    await refuses(unlock(envelope, line), 'passphrase');
    await refuses(unlock(envelope, { ...line, passphrase: '' }), 'passphrase');
    const open = await sealContent(await createLock(recall()), 'x');
    await refuses(unlock(open, { ...line, passphrase: 'fish' }), 'passphrase');
  });

  it('refuses lines of the wrong length, illegal moves and a start given in recall mode', async () => {
    const envelope = await sealContent(await createLock(recall()), 'x');
    await refuses(unlock(envelope, { blockId: 'b1', moves: ['e2e4', 'e7e5'] }), 'wrong-length');
    await refuses(unlock(envelope, { blockId: 'b1', moves: ['e2e4', 'e7e5', 'e1e2x'] }), 'illegal-move');
    await refuses(unlock(envelope, { blockId: 'b1', moves: recall().moves, start: recall().start }), 'invalid-input');
    await refuses(unlock(envelope, { blockId: '', moves: recall().moves }), 'invalid-input');
  });

  it('is bound to its block', async () => {
    const envelope = await sealContent(await createLock(recall()), 'x');
    await refuses(unlock(envelope, { blockId: 'b2', moves: recall().moves }), 'wrong-solution');
  });

  it.each<[string, (envelope: LockEnvelope) => unknown]>([
    ['the iteration count', (e) => ({ ...e, kdf: { ...e.kdf, iter: e.kdf.iter + 1 } })],
    ['the salt', (e) => ({ ...e, salt: `${e.salt.slice(0, -1)}${e.salt.endsWith('A') ? 'B' : 'A'}` })],
    ['the plies', (e) => ({ ...e, plies: e.plies + 1 })],
    ['the secret', (e) => ({ ...e, secret: 'none' })],
    ['the start', (e) => ({ ...e, start: e.start!.replace(' 0 1', ' 0 2') })],
    ['the mode', (e) => ({ ...e, mode: 'hidden-start', start: undefined })],
    ['the ciphertext', (e) => ({ ...e, content: { ...e.content, ct: `${e.content.ct[0] === 'A' ? 'B' : 'A'}${e.content.ct.slice(1)}` } })],
    ['the IV', (e) => ({ ...e, content: { ...e.content, iv: `${e.content.iv[0] === 'A' ? 'B' : 'A'}${e.content.iv.slice(1)}` } })],
  ])('fails to open once %s is changed', async (_field, tamper) => {
    const lock = await createLock(recall({ passphrase: 'p' }));
    const envelope = tamper(await sealContent(lock, 'x')) as LockEnvelope;
    await refuses(openContent(envelope, lock), 'wrong-solution');
  });

  it('refuses an envelope from a newer version before deriving anything', async () => {
    const envelope = await sealContent(await createLock(recall()), 'x');
    await refuses(unlock({ ...envelope, v: 2 as 1 }, { blockId: 'b1', moves: recall().moves }), 'unsupported');
    await refuses(unlock({ ...envelope, kdf: { alg: 'Argon2id' as 'PBKDF2-SHA256', iter: 1 } }, { blockId: 'b1', moves: recall().moves }), 'unsupported');
  });

  it.each<[string, (envelope: LockEnvelope) => unknown, string]>([
    ['an iteration count over the bound', (e) => ({ ...e, kdf: { ...e.kdf, iter: 1e12 } }), 'invalid-input'],
    ['an iteration count of zero', (e) => ({ ...e, kdf: { ...e.kdf, iter: 0 } }), 'invalid-input'],
    ['a fractional iteration count', (e) => ({ ...e, kdf: { ...e.kdf, iter: 100_000.5 } }), 'invalid-input'],
    ['an iteration count as text', (e) => ({ ...e, kdf: { ...e.kdf, iter: '100000' } }), 'invalid-input'],
    ['no kdf', (e) => ({ ...e, kdf: undefined }), 'unsupported'],
    ['an unknown game', (e) => ({ ...e, game: 'go' }), 'unsupported'],
    ['an inherited game name', (e) => ({ ...e, game: 'toString' }), 'unsupported'],
    ['an unknown mode', (e) => ({ ...e, mode: 'puzzle' }), 'unsupported'],
    ['an unknown secret', (e) => ({ ...e, secret: 'server' }), 'unsupported'],
    ['too many plies', (e) => ({ ...e, plies: 81 }), 'wrong-length'],
    ['fractional plies', (e) => ({ ...e, plies: 2.5 }), 'wrong-length'],
    ['a short salt', (e) => ({ ...e, salt: 'AAAA' }), 'invalid-input'],
    ['a long start', (e) => ({ ...e, start: 'x'.repeat(121) }), 'invalid-input'],
    ['a recall lock without its start', (e) => ({ ...e, start: undefined }), 'invalid-input'],
  ])('refuses an envelope with %s before deriving anything', async (_what, change, code) => {
    const envelope = change(await sealContent(await createLock(recall()), 'x')) as LockEnvelope;
    await refuses(unlock(envelope, { blockId: 'b1', moves: recall().moves }), code);
  });

  it.each<[string, (content: LockEnvelope['content']) => unknown]>([
    ['a short IV', (c) => ({ ...c, iv: c.iv.slice(4) })],
    ['an IV that is not base64url', (c) => ({ ...c, iv: `${c.iv.slice(1)}+` })],
    ['a ciphertext over 256 KiB', (c) => ({ ...c, ct: 'A'.repeat(349_548) })],
    ['no ciphertext', (c) => ({ iv: c.iv })],
    ['no content', () => undefined],
  ])('refuses content with %s before decrypting', async (_what, change) => {
    const lock = await createLock(recall());
    const envelope = await sealContent(lock, 'x');
    await refuses(openContent({ ...envelope, content: change(envelope.content) as LockEnvelope['content'] }, lock), 'invalid-input');
  });

  it('refuses a line longer than an envelope may record', async () => {
    const moves = Array.from({ length: 81 }, (_, i) => (i % 4 === 0 ? '32-27' : i % 4 === 1 ? '1-6' : i % 4 === 2 ? '27-32' : '6-1'));
    await refuses(createLock({ game: 'checkers', mode: 'recall', blockId: 'n', start: 'W:WK32:BK1', moves, iterations: FAST }), 'wrong-length');
    const lock = await createLock({ game: 'checkers', mode: 'recall', blockId: 'n', start: 'W:WK32:BK1', moves: moves.slice(0, 80), iterations: FAST });
    expect(validator.validateDef(await sealContent(lock, 'x'), 'SiteDocument', 'LockEnvelope')).toBe(true);
  });

  it('re-seals under the same salt and key with a fresh IV', async () => {
    const lock = await createLock(recall());
    const [a, b] = [await sealContent(lock, 'one'), await sealContent(lock, 'two')];
    expect(a.salt).toBe(b.salt);
    expect((await unlockKey(a, { blockId: 'b1', moves: recall().moves })).header).toEqual(lock.header);
    expect(a.content.iv).not.toBe(b.content.iv);
    expect(await openContent(b, await unlockKey(a, { blockId: 'b1', moves: recall().moves }))).toBe('two');
    expect((await createLock(recall())).header.salt).not.toBe(lock.header.salt);
  });

  it('pads to 1 KiB, then powers of two, up to 256 KiB', async () => {
    const lock = await createLock(recall());
    const size = async (markdown: string) => fromBase64Url((await sealContent(lock, markdown)).content.ct).length - 16;
    expect(await size('')).toBe(1024);
    expect(await size('a'.repeat(990))).toBe(1024);
    expect(await size('a'.repeat(1000))).toBe(2048);
    expect(await size('é'.repeat(1100))).toBe(4096);
    const largest = 'a'.repeat(256 * 1024 - 40);
    expect(await size(largest)).toBe(256 * 1024);
    const envelope = await sealContent(lock, largest);
    expect(validator.validateDef(envelope, 'SiteDocument', 'LockEnvelope')).toBe(true);
    await refuses(sealContent(lock, 'a'.repeat(256 * 1024)), 'too-large');
  });

  it('refuses iteration counts outside the bounds and a recall line without moves', async () => {
    for (const iterations of [ITERATIONS.min - 1, ITERATIONS.max + 1, 100_000.5]) await refuses(createLock(recall({ iterations })), 'invalid-input');
    await refuses(createLock(recall({ moves: [] })), 'wrong-length');
    await refuses(createLock(recall({ moves: ['e2e5'] })), 'illegal-move');
  });

  it('refuses a key input field over 65535 bytes', async () => {
    await refuses(createLock(recall({ passphrase: 'p'.repeat(65536) })), 'invalid-input');
  });

  it('refuses decrypted content in a format it does not know', async () => {
    const vector = vectors.find((v) => v.iterations === ITERATIONS.default)!;
    const key = await crypto.subtle.importKey('raw', bytes(vector.expected.contentKey), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const iv = bytes(vector.iv);
    const utf8 = (text: string) => new TextEncoder().encode(text);
    for (const plaintext of [utf8('{"v":2,"markdown":"x"}'), utf8('{"v":1}'), utf8('null'), utf8('{"v":1,'), new Uint8Array([0x7b, 0xff, 0x7d])]) {
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes(vector.expected.additionalData) }, key, plaintext);
      const envelope = { ...header(vector), content: { iv: vector.expected.iv, ct: toBase64Url(new Uint8Array(ct)) } };
      await refuses(openContent(envelope, { header: header(vector), blockId: vector.blockId, key }), 'unsupported');
    }
  });
});
