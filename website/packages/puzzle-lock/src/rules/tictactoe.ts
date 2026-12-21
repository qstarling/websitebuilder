/**
 * Tic-tac-toe. A position is the nine cells row by row, each `x`, `o` or `.`, then `:` and the side to move:
 * `x..o.....:x`. A move is the cell's index, `0` to `8`. Either side may have started, so with equal counts either
 * may be to move.
 */
import { LockError } from '../errors.js';
import type { GameRules } from './index.js';

interface Position {
  readonly cells: string;
  readonly turn: 'x' | 'o';
}

const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

const hasLine = (cells: string, side: string): boolean => LINES.some((line) => line.every((cell) => cells[cell] === side));

const count = (cells: string, side: string): number => cells.split(side).length - 1;

function parse(start: string): Position {
  const match = /^([xo.]{9}):([xo])$/.exec(start);
  const invalid = (why: string) => new LockError('invalid-position', `Not a tic-tac-toe position: ${why}.`);
  if (!match) throw invalid('expected nine cells of x, o or ".", then ":" and x or o');
  const [, cells, turn] = match as unknown as [string, string, 'x' | 'o'];
  const other = turn === 'x' ? 'o' : 'x';
  const lead = count(cells, other) - count(cells, turn);
  if (lead !== 0 && lead !== 1) throw invalid(`${turn} cannot be to move with these counts`);
  // The side to move cannot have won already, and the other side only with the last move.
  if (hasLine(cells, turn)) throw invalid(`${turn} has a line but is to move`);
  return { cells, turn };
}

const legalMoves = ({ cells, turn }: Position): string[] =>
  hasLine(cells, turn === 'x' ? 'o' : 'x') ? [] : [...cells].flatMap((cell, index) => (cell === '.' ? [String(index)] : []));

function play(position: Position, move: string): Position {
  if (!legalMoves(position).includes(move)) throw new LockError('illegal-move', `"${move}" is not a legal tic-tac-toe move here.`);
  const index = Number(move);
  const cells = position.cells.slice(0, index) + position.turn + position.cells.slice(index + 1);
  return { cells, turn: position.turn === 'x' ? 'o' : 'x' };
}

export const rules: GameRules<Position> = {
  initial: '.........:x',
  parse,
  format: ({ cells, turn }) => `${cells}:${turn}`,
  setup: parse,
  legalMoves,
  play,
};
