/**
 * What the lock dialog (LockDialog.tsx) does with a locked block's secrets: sealing Markdown under a line played on
 * the board, opening a lock again from a replay or a solution backup, and the checks and hints around them. The
 * plaintext, the line and the passphrase are only ever arguments and return values here: they live in the dialog
 * while it is open, never in the document, so autosave, sync, the undo stack, local history and crash exports only
 * ever see the envelope (packages/puzzle-lock).
 */

import { slugify } from '@portfolio-blog/document';
import { ITERATIONS, MAX_PLIES, MAX_START, createLock, sealContent, unlock, type Attempt, type Game, type LockEnvelope, type LockHeader, type Mode } from '@portfolio-blog/puzzle-lock';
import { markdownImageUrls } from '@portfolio-blog/renderer';

/** A lock's secret: the game, the start position (canonical), the line, and the passphrase if there is one. */
export interface Solution {
  readonly game: Game;
  readonly mode: Mode;
  readonly start: string;
  readonly moves: readonly string[];
  readonly passphrase?: string;
}

/** The games a locked block can be played with, by their names in a lock. */
export const GAME_NAMES: Record<Game, string> = { tictactoe: 'Tic-tac-toe', checkers: 'Checkers (English)', chess: 'Chess' };

/** What a lock's public header says about it: "Chess, recall: a line of 3 moves, with a passphrase." */
export function lockSummary({ game, mode, plies, secret }: Pick<LockEnvelope, 'game' | 'mode' | 'plies' | 'secret'>): string {
  const line = plies === 0 ? 'the position alone' : `a line of ${plies} ${plies === 1 ? 'move' : 'moves'}`;
  return `${GAME_NAMES[game] ?? game}, ${mode === 'recall' ? 'recall' : 'hidden start'}: ${line}${secret === 'passphrase' ? ', with a passphrase' : ''}.`;
}

/** `iterations` as a whole number within puzzle-lock's bounds, or its default when it is not a number. */
export const clampIterations = (iterations: number): number =>
  (Number.isFinite(iterations) ? Math.min(ITERATIONS.max, Math.max(ITERATIONS.min, Math.round(iterations))) : ITERATIONS.default);

/**
 * The content's Markdown, sealed under `solution` for the block `blockId`, with a fresh salt (`createLock`) and IV
 * (`sealContent`) every time, and the iteration count within puzzle-lock's bounds.
 */
export async function sealLock(blockId: string, solution: Solution, markdown: string, iterations: number): Promise<LockEnvelope> {
  const { game, mode, start, moves, passphrase } = solution;
  return sealContent(await createLock({ game, mode, blockId, start, moves, passphrase, iterations: clampIterations(iterations) }), markdown);
}

/** Opens `lock` with an attempt, returning the Markdown and the solution it was locked with. */
export async function openLock(lock: LockEnvelope, attempt: Attempt): Promise<{ markdown: string; solution: Solution }> {
  const markdown = await unlock(lock, attempt);
  const start = lock.mode === 'recall' ? lock.start! : attempt.start!;
  return { markdown, solution: withPassphrase({ game: lock.game, mode: lock.mode, start, moves: [...attempt.moves] }, attempt.passphrase) };
}

/** `value` with `passphrase` added, unless there is none ('' is none: a lock never has an empty one). */
export function withPassphrase<T extends object>(value: T, passphrase: string | undefined): T & { passphrase?: string } {
  return passphrase ? { ...value, passphrase } : value;
}

/** Why the content cannot be locked as it is, or null. */
export function contentProblem(markdown: string): string | null {
  if (markdown.trim() === '') return 'Write the content to lock.';
  // The asset clean-up cannot see images inside a lock, so locked content is text only for now.
  if (markdownImageUrls(markdown).length > 0) return 'Locked content is text only: remove the images from it.';
  return null;
}

/** Why `solution` cannot lock content, or null: a recall line needs a move, and a passphrase must not be blank. */
export function solutionProblem(solution: Solution | null): string | null {
  if (!solution) return 'Set up the position and start playing, then play the line.';
  if (solution.mode === 'recall' && solution.moves.length === 0) return 'Play at least one move: the line is the key.';
  if (solution.passphrase !== undefined && solution.passphrase.trim() === '') return 'A passphrase cannot be only spaces.';
  return null;
}

/** A warning when the public teaser gives away the content's first line, or null. */
export function teaserLeak(teaser: string, markdown: string): string | null {
  const first = markdown.split('\n').map((line) => line.replace(/^[\s#>*+-]+/, '').trim()).find((line) => line !== '');
  return first !== undefined && first.length >= 8 && teaser.toLowerCase().includes(first.toLowerCase())
    ? 'The teaser repeats the content’s first line, which anyone can read.'
    : null;
}

export type Strength = 'none' | 'weak' | 'fair' | 'strong';

/** Possible characters of each kind, for a passphrase that is not words. */
const KINDS: [RegExp, number][] = [[/[a-z]/, 26], [/[A-Z]/, 26], [/\d/, 10], [/[^a-zA-Z\d\s]/, 33]];

/**
 * A rough, cautious guess at how hard a passphrase is to guess, in bits: about 11 for each of three or more words
 * (people pick common words), otherwise half of what its length and kinds of character would give at random.
 */
export function passphraseStrength(passphrase: string): { strength: Strength; hint: string } {
  const text = passphrase.trim();
  if (text === '') return { strength: 'none', hint: 'Without a passphrase, anyone who knows or finds the line can read the content.' };
  const words = text.split(/\s+/).length;
  const pool = KINDS.reduce((sum, [kind, size]) => sum + (kind.test(text) ? size : 0), 0);
  const bits = Math.round(words >= 3 ? words * 11 : (text.length * Math.log2(Math.max(pool, 2))) / 2);
  if (bits < 40) return { strength: 'weak', hint: `Weak (about ${bits} bits): a computer could guess it. Use four or more random words.` };
  if (bits < 60) return { strength: 'fair', hint: `Fair (about ${bits} bits). Five or more random words would be strong.` };
  return { strength: 'strong', hint: `Strong (about ${bits} bits), if it is random rather than a phrase people know.` };
}

/** A solution backup's format: what the owner keeps on their device to unlock the block again. */
const BACKUP_FORMAT = 'pb-lock-solution';

/**
 * The solution backup file for `blockId`: its game, mode, start and line, but neither the passphrase nor the content.
 * The dialog hands it to the browser as a download; it is never sent anywhere.
 */
export function backupFile(blockId: string, label: string, { game, mode, start, moves }: Solution): { name: string; text: string } {
  const text = JSON.stringify({ format: BACKUP_FORMAT, v: 1, blockId, game, mode, start, moves }, null, 2);
  return { name: `${slugify(label, 'locked-content')}.pblock.json`, text: `${text}\n` };
}

/** The largest solution backup read, in bytes: a backup of the longest line is a few KB. */
export const MAX_BACKUP_BYTES = 16 * 1024;
/** The longest move spelling read: checkers' longest jump is about 40 characters. */
const MAX_MOVE = 64;
const BACKUP_KEYS = new Set(['format', 'v', 'blockId', 'game', 'mode', 'start', 'moves']);

/** The parsed backup when `text` is one in the format's shape and bounds, or null. The file is untrusted input. */
function parseBackup(text: string): { blockId: unknown; game: unknown; mode: unknown; start: string; moves: string[] } | null {
  if (text.length > MAX_BACKUP_BYTES) return null;
  let backup: unknown;
  try {
    backup = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof backup !== 'object' || backup === null || Array.isArray(backup) || !Object.keys(backup).every((key) => BACKUP_KEYS.has(key))) return null;
  const { format, v, start, moves } = backup as Partial<Record<string, unknown>>;
  const bounded = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
  if (format !== BACKUP_FORMAT || v !== 1 || !bounded(start, MAX_START) || !Array.isArray(moves) || moves.length > MAX_PLIES || !moves.every((move) => bounded(move, MAX_MOVE))) return null;
  return backup as ReturnType<typeof parseBackup>;
}

/** The attempt (without the passphrase) a solution backup makes for `lock` on `blockId`; throws, saying why, if none. */
export function readBackup(text: string, blockId: string, lock: LockHeader): Omit<Attempt, 'passphrase'> {
  const backup = parseBackup(text);
  if (!backup) throw new Error('This file is not a solution backup.');
  if (backup.blockId !== blockId) throw new Error('This backup is for another locked block.');
  if (backup.game !== lock.game || backup.mode !== lock.mode || backup.moves.length !== lock.plies) throw new Error('This backup is for an earlier lock of this block.');
  return { blockId, moves: backup.moves, ...(lock.mode === 'hidden-start' ? { start: backup.start } : {}) };
}
