/**
 * The key: PBKDF2-SHA256 over a length-prefixed, domain-separated encoding of everything the visitor must get right,
 * then HKDF-SHA256 to the AES-256-GCM content key.
 *
 *   P = LP("pb-lock/v1") ‖ LP(game) ‖ LP(mode) ‖ LP(start) ‖ LP(blockId) ‖ LP(plies) ‖ LP(ply_1) ‖ … ‖ LP(ply_n)
 *       [‖ LP("pass") ‖ LP(NFKC(passphrase))]
 *   S = PBKDF2-SHA256(P, salt, iter) → 32 bytes
 *   K = HKDF-SHA256(S, salt = ∅, info = "pb-lock/v1/content")
 *
 * `start` is the canonical start position: public in recall mode, set up by the visitor in hidden-start mode.
 * `plies` is the decimal move count. Every move is in its game's canonical spelling (see rules/).
 */
import { lengthPrefixed, utf8 } from './bytes.js';
import type { Game, Mode } from './rules/index.js';

export const DOMAIN = 'pb-lock/v1';
const CONTENT_INFO = utf8(`${DOMAIN}/content`);

export interface KeyInput {
  readonly game: Game;
  readonly mode: Mode;
  readonly start: string;
  readonly blockId: string;
  readonly moves: readonly string[];
  readonly passphrase?: string;
}

export function kdfInput({ game, mode, start, blockId, moves, passphrase }: KeyInput): Uint8Array<ArrayBuffer> {
  const pass = passphrase === undefined ? [] : ['pass', passphrase.normalize('NFKC')];
  return lengthPrefixed([DOMAIN, game, mode, start, blockId, String(moves.length), ...moves, ...pass]);
}

export async function deriveSeed(input: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}

/** The content key, which cannot be exported: it lives only in the page or editor that derived it. */
export async function contentKey(seed: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: CONTENT_INFO },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
