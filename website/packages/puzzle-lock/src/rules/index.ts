/**
 * The games whose moves are a lock's key. Each one parses and validates a start position, spells it canonically, and
 * lists the legal moves in canonical spelling, sorted: the editor and a visitor's page must agree on both byte for
 * byte, as they are key material. A game's rules load on their own, so a page with a tic-tac-toe lock never loads
 * chess.
 */
import type { LockEnvelope } from '@portfolio-blog/schema-ts';

export type Game = LockEnvelope['game'];
export type Mode = LockEnvelope['mode'];

export interface GameRules<P = unknown> {
  /** The game's usual start position, canonical. */
  readonly initial: string;
  /** A position from its text, or a `LockError` ('invalid-position') if the rules refuse it. */
  parse(start: string): P;
  /** The canonical text of a position: `format(parse(x))` is the same for every spelling of one position. */
  format(position: P): string;
  /**
   * The position a hidden-start lock starts from, given the one a visitor set up: only what setting up asks for
   * counts. In chess that is the placement and the side to move; castling rights follow from where the kings and
   * rooks stand, there is no en-passant square, and the counters are `0 1`. Elsewhere it is `parse`.
   */
  setup(start: string): P;
  /** Every legal move, canonically spelled, in code-unit order. Empty once the game is over. */
  legalMoves(position: P): string[];
  /** The position after `move`, or a `LockError` ('illegal-move') unless `move` is one of `legalMoves`. */
  play(position: P, move: string): P;
}

const LOADERS: Record<Game, () => Promise<{ rules: GameRules }>> = {
  tictactoe: () => import('./tictactoe.js'),
  checkers: () => import('./checkers.js'),
  chess: () => import('./chess.js'),
};

export const GAMES = Object.keys(LOADERS) as Game[];

export async function loadRules(game: Game): Promise<GameRules> {
  const loader = Object.hasOwn(LOADERS, game) ? LOADERS[game] : undefined;
  if (!loader) throw new TypeError(`Unknown game "${String(game)}".`);
  return (await loader()).rules;
}
