/**
 * Standard chess, on chess.js (BSD-2-Clause). A position is FEN, normalised so one position has one spelling:
 * castling rights only where the king and that rook stand on their squares, the en-passant square only when an
 * en-passant capture is legal, and the halfmove and fullmove counters as given. A hidden-start lock's position is set
 * up from the placement and the side to move only (`setup`). A move is lowercase UCI: `e2e4`, a
 * promotion with its piece, `e7e8q`, and castling as the king's two-square move, `e1g1`.
 */
import { Chess, type Color, type Square } from 'chess.js';
import { LockError } from '../errors.js';
import type { GameRules } from './index.js';

/** A position is its canonical FEN. */
type Position = string;

/** Each castling right, with the squares its king and rook must stand on. */
const CASTLING = [['K', 'w', 'e1', 'h1'], ['Q', 'w', 'e1', 'a1'], ['k', 'b', 'e8', 'h8'], ['q', 'b', 'e8', 'a8']] as const;

const stands = (chess: Chess, square: Square, type: 'k' | 'r', color: Color): boolean => {
  const piece = chess.get(square);
  return piece?.type === type && piece.color === color;
};

function canonical(chess: Chess): Position {
  const [board, turn, rights, ep, halfmove, fullmove] = chess.fen({ forceEnpassantSquare: true }).split(' ');
  const castling = CASTLING.filter(([right, color, king, rook]) => rights.includes(right) && stands(chess, king, 'k', color) && stands(chess, rook, 'r', color))
    .map(([right]) => right)
    .join('');
  const enPassant = chess.moves({ verbose: true }).some((move) => move.isEnPassant()) ? ep : '-';
  return [board, turn, castling || '-', enPassant, halfmove, fullmove].join(' ');
}

function parse(start: string): Position {
  const invalid = (why: string) => new LockError('invalid-position', `Not a chess position: ${why}.`);
  let chess: Chess;
  try {
    chess = new Chess(start);
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : String(error));
  }
  const turn = chess.turn();
  const waiting: Color = turn === 'w' ? 'b' : 'w';
  if (chess.isAttacked(chess.findPiece({ type: 'k', color: waiting })[0], turn)) throw invalid('the side not to move is in check');
  // chess.js takes any en-passant square on the right rank; it must be just behind a pawn that has just moved two.
  const ep = start.split(/\s+/)[3];
  if (ep !== '-') {
    const forward = turn === 'w' ? -1 : 1;
    const square = (rank: number) => `${ep[0]}${rank}` as Square;
    const rank = Number(ep[1]);
    const pawn = chess.get(square(rank + forward));
    if (pawn?.type !== 'p' || pawn.color !== waiting || chess.get(square(rank)) || chess.get(square(rank - forward))) {
      throw invalid(`no pawn can just have passed ${ep}`);
    }
  }
  return canonical(chess);
}

/** Only the placement and the side to move of `start`, with every castling right its kings and rooks allow. */
function setup(start: string): Position {
  const [placement = '', turn = ''] = start.trim().split(/\s+/);
  return parse(`${placement} ${turn} KQkq - 0 1`);
}

const legalMoves = (position: Position): string[] => new Chess(position).moves({ verbose: true }).map((move) => move.lan).sort();

function play(position: Position, move: string): Position {
  const chess = new Chess(position);
  const found = chess.moves({ verbose: true }).find((candidate) => candidate.lan === move);
  if (!found) throw new LockError('illegal-move', `"${move}" is not a legal chess move here.`);
  chess.move(found);
  return canonical(chess);
}

export const rules: GameRules<Position> = {
  initial: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  parse,
  format: (position) => position,
  setup,
  legalMoves,
  play,
};
