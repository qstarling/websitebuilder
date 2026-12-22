import { createEmptyDocument, serializeDocument } from '@portfolio-blog/document';
import { ITERATIONS, LockError, type LockEnvelope } from '@portfolio-blog/puzzle-lock';
import { describe, expect, it } from 'vitest';
import { MAX_BACKUP_BYTES, backupFile, clampIterations, contentProblem, lockSummary, openLock, passphraseStrength, readBackup, sealLock, solutionProblem, teaserLeak, type Solution } from './lock-state';

const RECALL: Solution = { game: 'tictactoe', mode: 'recall', start: '.........:x', moves: ['4', '0', '8'] };
const HIDDEN: Solution = { game: 'chess', mode: 'hidden-start', start: 'k7/4P3/8/8/8/8/8/K7 w - - 0 1', moves: ['e7e8q'], passphrase: 'violet lantern' };
const seal = (solution: Solution, markdown = '# Secret\n\nPLAIN-MARKER') => sealLock('locked-1', solution, markdown, ITERATIONS.min);

describe('sealing and opening a lock', () => {
  it('seals with a fresh salt and IV each time, and nothing of the content, line or passphrase is in the document', async () => {
    const [first, second] = await Promise.all([seal(HIDDEN), seal(HIDDEN)]);
    expect(first.salt).not.toBe(second.salt);
    expect(first.content.iv).not.toBe(second.content.iv);
    const doc = createEmptyDocument();
    doc.nodes['locked-1'] = { id: 'locked-1', type: 'locked', parentId: 'home', order: 0, properties: { label: 'Locked', lock: first } };
    const json = serializeDocument(doc)!;
    for (const secret of ['PLAIN-MARKER', 'violet', 'e7e8q', 'k7/4P3']) expect(json).not.toContain(secret);
  });

  it('opens with the line it was sealed with, giving back the content and the solution', async () => {
    const lock = await seal(RECALL);
    expect(await openLock(lock, { blockId: 'locked-1', moves: RECALL.moves })).toEqual({ markdown: '# Secret\n\nPLAIN-MARKER', solution: RECALL });
    const hidden = await seal(HIDDEN);
    const attempt = { blockId: 'locked-1', start: HIDDEN.start, moves: HIDDEN.moves, passphrase: HIDDEN.passphrase };
    expect((await openLock(hidden, attempt)).solution).toEqual(HIDDEN);
  });

  it('refuses a wrong line, passphrase or block', async () => {
    const lock = await seal(HIDDEN);
    const attempt = { blockId: 'locked-1', start: HIDDEN.start, moves: HIDDEN.moves, passphrase: HIDDEN.passphrase };
    for (const wrong of [{ ...attempt, moves: ['e7e8r'] }, { ...attempt, passphrase: 'violet lanterns' }, { ...attempt, blockId: 'locked-2' }]) {
      await expect(openLock(lock, wrong)).rejects.toMatchObject({ code: 'wrong-solution' });
    }
    await expect(openLock(lock, { ...attempt, moves: ['e7e6'] })).rejects.toBeInstanceOf(LockError);
  });
});

describe('solution backups', () => {
  const header = { v: 1, game: 'chess', mode: 'hidden-start', secret: 'passphrase', kdf: { alg: 'PBKDF2-SHA256', iter: ITERATIONS.min }, salt: 'A'.repeat(22), plies: 1 } as const;

  it('keep the line and the start, not the passphrase, and make the attempt that opens the block', () => {
    const file = backupFile('locked-1', 'My endgame', HIDDEN);
    expect(file.name).toBe('my-endgame.pblock.json');
    expect(file.text).not.toContain('violet');
    expect(readBackup(file.text, 'locked-1', header)).toEqual({ blockId: 'locked-1', start: HIDDEN.start, moves: HIDDEN.moves });
    // A recall lock's start is its own, not the backup's.
    const recall = backupFile('locked-1', '', RECALL);
    expect(recall.name).toBe('locked-content.pblock.json');
    expect(readBackup(recall.text, 'locked-1', { ...header, game: 'tictactoe', mode: 'recall', start: RECALL.start, plies: 3 })).toEqual({ blockId: 'locked-1', moves: RECALL.moves });
  });

  it('refuse a file that is not one, or is for another block or an earlier lock', () => {
    const { text } = backupFile('locked-1', 'x', HIDDEN);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const bad = [
      'not json', 'null', '{}', '[]', JSON.stringify({ ...parsed, moves: [1] }),
      // Outside the format's bounds, or with fields it does not have.
      JSON.stringify({ ...parsed, moves: Array(81).fill('e7e8q') }),
      JSON.stringify({ ...parsed, moves: ['x'.repeat(65)] }),
      JSON.stringify({ ...parsed, start: 'k'.repeat(121) }),
      JSON.stringify({ ...parsed, passphrase: 'violet lantern' }),
      `${text}${' '.repeat(MAX_BACKUP_BYTES)}`,
    ];
    for (const wrong of bad) {
      expect(() => readBackup(wrong, 'locked-1', header)).toThrow('This file is not a solution backup.');
    }
    expect(() => readBackup(text, 'locked-2', header)).toThrow('This backup is for another locked block.');
    expect(() => readBackup(text, 'locked-1', { ...header, plies: 2 })).toThrow('This backup is for an earlier lock of this block.');
    expect(() => readBackup(text, 'locked-1', { ...header, game: 'checkers' })).toThrow('This backup is for an earlier lock of this block.');
  });
});

describe('key rounds', () => {
  it('are kept within puzzle-lock\'s bounds, whatever the dialog asks for', async () => {
    expect(clampIterations(ITERATIONS.strong)).toBe(ITERATIONS.strong);
    expect(clampIterations(1)).toBe(ITERATIONS.min);
    expect(clampIterations(1e12)).toBe(ITERATIONS.max);
    expect(clampIterations(Number.NaN)).toBe(ITERATIONS.default);
    expect(clampIterations(150_000.4)).toBe(150_000);
    expect((await sealLock('locked-1', RECALL, 'x', 10)).kdf.iter).toBe(ITERATIONS.min);
  });
});

describe('checks and hints', () => {
  it('needs text-only content, a line to lock with and a passphrase that is not blank', () => {
    expect(contentProblem('  ')).toBe('Write the content to lock.');
    expect(contentProblem('A ![picture](asset:img-0123456789abcdef) here')).toBe('Locked content is text only: remove the images from it.');
    expect(contentProblem('Text and a [link](/about).')).toBeNull();
    expect(solutionProblem(null)).toBe('Set up the position and start playing, then play the line.');
    expect(solutionProblem({ ...RECALL, moves: [] })).toBe('Play at least one move: the line is the key.');
    expect(solutionProblem({ ...HIDDEN, moves: [] })).toBeNull();
    expect(solutionProblem({ ...RECALL, passphrase: '   ' })).toBe('A passphrase cannot be only spaces.');
  });

  it('warns when the teaser gives the first line away', () => {
    expect(teaserLeak('Starts: the treasure is buried', '# The treasure is buried\n\nUnder the oak.')).toMatch(/repeats/);
    expect(teaserLeak('A secret', '# The treasure is buried')).toBeNull();
    expect(teaserLeak('Hi', '# Hi')).toBeNull();
  });

  it('rates a passphrase cautiously', () => {
    expect(passphraseStrength('').strength).toBe('none');
    expect(passphraseStrength('hunter2').strength).toBe('weak');
    expect(passphraseStrength('violet lantern harbour pickle').strength).toBe('fair');
    expect(passphraseStrength('violet lantern harbour pickle meadow cobalt').hint).toMatch(/^Strong \(about 66 bits\)/);
    expect(passphraseStrength('Xk#9$mQ2!vLp@7zR&w4T').strength).toBe('strong');
  });

  it('sums up a lock from its public header', () => {
    const lock = { game: 'chess', mode: 'recall', plies: 3, secret: 'passphrase' } as LockEnvelope;
    expect(lockSummary(lock)).toBe('Chess, recall: a line of 3 moves, with a passphrase.');
    expect(lockSummary({ ...lock, game: 'tictactoe', mode: 'hidden-start', plies: 0, secret: 'none' })).toBe('Tic-tac-toe, hidden start: the position alone.');
    expect(lockSummary({ ...lock, game: 'checkers', plies: 1, secret: 'none' })).toBe('Checkers (English), recall: a line of 1 move.');
  });
});
