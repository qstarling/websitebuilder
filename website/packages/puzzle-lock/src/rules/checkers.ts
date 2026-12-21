/**
 * English checkers (American draughts) on 8x8, squares 1 to 32 in standard PDN numbering. Black starts on 1-12 and
 * moves first, towards 32; white starts on 21-32. Captures are compulsory, but not the longest one; a jump goes on
 * while it can, and a man that reaches the far row is crowned and stops there.
 *
 * A position is PDN FEN with each side's pieces in ascending order and kings marked `K`:
 * `B:W18,24,27,K28:B12,16,K22` (black to move). A simple move is `11-15`. A jump lists every landing square,
 * `18x25x32`, as two capture paths can end on the same square.
 */
import { LockError } from '../errors.js';
import type { GameRules } from './index.js';

type Side = 'B' | 'W';

interface Position {
  /** Square n is index n - 1: `.` empty, `b`/`w` a man, `B`/`W` a king. */
  readonly board: string;
  readonly turn: Side;
}

const row = (square: number): number => Math.floor((square - 1) / 4);
const col = (square: number): number => 2 * ((square - 1) % 4) + (row(square) % 2 === 0 ? 1 : 0);
const at = (r: number, c: number): number => (r >= 0 && r < 8 && c >= 0 && c < 8 && (r + c) % 2 === 1 ? r * 4 + Math.floor(c / 2) + 1 : 0);

/** Diagonal directions as [row, column] steps: black men use the first two, white men the last two. */
const DIRECTIONS = [[1, -1], [1, 1], [-1, -1], [-1, 1]] as const;
const SQUARES = Array.from({ length: 32 }, (_, i) => i + 1);
/** STEP[s][d] and JUMP[s][d]: the square one and two steps from s in direction d, or 0 off the board. */
const STEP = [[], ...SQUARES.map((s) => DIRECTIONS.map(([dr, dc]) => at(row(s) + dr, col(s) + dc)))];
const JUMP = [[], ...SQUARES.map((s) => DIRECTIONS.map(([dr, dc]) => at(row(s) + 2 * dr, col(s) + 2 * dc)))];

const sideOf = (piece: string): Side | null => (piece === '.' ? null : (piece.toUpperCase() as Side));
const isKing = (piece: string): boolean => piece === 'B' || piece === 'W';
const directions = (piece: string): number[] => (isKing(piece) ? [0, 1, 2, 3] : piece === 'b' ? [0, 1] : [2, 3]);
/** Whether a man of `side` on `square` has reached the far row. */
const crowns = (side: Side, square: number): boolean => row(square) === (side === 'B' ? 7 : 0);

function jumps(board: string, from: number, piece: string, path: number[], taken: ReadonlySet<number>, out: string[]): void {
  let extended = false;
  for (const d of directions(piece)) {
    const over = STEP[from][d];
    const to = JUMP[from][d];
    const victim = board[over - 1];
    if (to === 0 || taken.has(over) || board[to - 1] !== '.' || sideOf(victim) === null || sideOf(victim) === sideOf(piece)) continue;
    extended = true;
    const landing = [...path, to];
    if (!isKing(piece) && crowns(sideOf(piece)!, to)) out.push(landing.join('x'));
    else jumps(board, to, piece, landing, new Set(taken).add(over), out);
  }
  if (!extended && path.length > 1) out.push(path.join('x'));
}

function legalMoves({ board, turn }: Position): string[] {
  const own = SQUARES.filter((s) => sideOf(board[s - 1]) === turn);
  const captures: string[] = [];
  for (const s of own) {
    // The jumping piece has left its square, so a king may land on it again.
    jumps(board.slice(0, s - 1) + '.' + board.slice(s), s, board[s - 1], [s], new Set(), captures);
  }
  if (captures.length > 0) return captures.sort();
  return own.flatMap((s) => directions(board[s - 1]).flatMap((d) => (STEP[s][d] !== 0 && board[STEP[s][d] - 1] === '.' ? [`${s}-${STEP[s][d]}`] : []))).sort();
}

function play(position: Position, move: string): Position {
  if (!legalMoves(position).includes(move)) throw new LockError('illegal-move', `"${move}" is not a legal checkers move here.`);
  const squares = move.split(/[-x]/).map(Number);
  const cells = [...position.board];
  const from = squares[0];
  const to = squares[squares.length - 1];
  if (move.includes('x')) {
    for (let i = 1; i < squares.length; i++) {
      const [a, b] = [squares[i - 1], squares[i]];
      cells[at((row(a) + row(b)) / 2, (col(a) + col(b)) / 2) - 1] = '.';
    }
  }
  const piece = cells[from - 1];
  cells[from - 1] = '.';
  cells[to - 1] = crowns(position.turn, to) ? piece.toUpperCase() : piece;
  return { board: cells.join(''), turn: position.turn === 'B' ? 'W' : 'B' };
}

const PIECE = /^(K?)([1-9]|[12][0-9]|3[0-2])$/;

function parse(start: string): Position {
  const invalid = (why: string) => new LockError('invalid-position', `Not an English checkers position: ${why}.`);
  const match = /^([BW]):([BW])([^:]*):([BW])([^:]*)$/.exec(start);
  if (!match || match[2] === match[4]) throw invalid('expected PDN FEN such as B:W21,22:B1,K2');
  const cells = Array<string>(32).fill('.');
  for (const [side, list] of [[match[2], match[3]], [match[4], match[5]]] as [Side, string][]) {
    const pieces = list === '' ? [] : list.split(',');
    if (pieces.length > 12) throw invalid(`${side === 'B' ? 'black' : 'white'} has more than 12 pieces`);
    for (const piece of pieces) {
      const [, king, number] = PIECE.exec(piece) ?? [];
      if (number === undefined) throw invalid(`"${piece}" is not a square 1-32, with K for a king`);
      const square = Number(number);
      if (cells[square - 1] !== '.') throw invalid(`square ${square} is listed twice`);
      if (!king && crowns(side, square)) throw invalid(`a man on ${square} would have been crowned`);
      cells[square - 1] = king ? side : side.toLowerCase();
    }
  }
  return { board: cells.join(''), turn: match[1] as Side };
}

function format({ board, turn }: Position): string {
  const list = (side: Side) =>
    SQUARES.flatMap((s) => (sideOf(board[s - 1]) === side ? [`${isKing(board[s - 1]) ? 'K' : ''}${s}`] : [])).join(',');
  return `${turn}:W${list('W')}:B${list('B')}`;
}

export const rules: GameRules<Position> = {
  initial: 'B:W21,22,23,24,25,26,27,28,29,30,31,32:B1,2,3,4,5,6,7,8,9,10,11,12',
  parse,
  format,
  setup: parse,
  legalMoves,
  play,
};
