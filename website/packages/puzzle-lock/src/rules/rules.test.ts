import { describe, expect, it } from 'vitest';
import { LockError } from '../errors';
import { rules as checkers } from './checkers';
import { rules as chess } from './chess';
import { GAMES, loadRules, type GameRules } from './index';
import { rules as tictactoe } from './tictactoe';

/** Leaf positions `depth` plies from `position`, counted through the canonical moves. */
function perft<P>(rules: GameRules<P>, position: P, depth: number): number {
  const moves = rules.legalMoves(position);
  return depth === 1 ? moves.length : moves.reduce((sum, move) => sum + perft(rules, rules.play(position, move), depth - 1), 0);
}

const refuses = (run: () => unknown, code: string) => expect(run).toThrow(expect.objectContaining({ name: 'LockError', code }));

describe('loadRules', () => {
  it('loads each game on demand', async () => {
    expect(await loadRules('tictactoe')).toBe(tictactoe);
    expect(await loadRules('checkers')).toBe(checkers);
    expect(await loadRules('chess')).toBe(chess);
    expect(GAMES).toEqual(['tictactoe', 'checkers', 'chess']);
  });

  it('refuses an unknown game, inherited names included', async () => {
    await expect(loadRules('go' as never)).rejects.toThrow(TypeError);
    await expect(loadRules('toString' as never)).rejects.toThrow(TypeError);
  });

  it('gives every initial position in its canonical spelling, with sorted moves', () => {
    for (const rules of [tictactoe, checkers, chess] as GameRules[]) {
      const position = rules.parse(rules.initial);
      expect(rules.format(position)).toBe(rules.initial);
      const moves = rules.legalMoves(position);
      expect(moves).toEqual([...moves].sort());
    }
  });
});

describe('tic-tac-toe', () => {
  it('counts every game: 255168 from the empty board', () => {
    const games = (cells: ReturnType<typeof tictactoe.parse>): number => {
      const moves = tictactoe.legalMoves(cells);
      return moves.length === 0 ? 1 : moves.reduce((sum, move) => sum + games(tictactoe.play(cells, move)), 0);
    };
    expect(games(tictactoe.parse(tictactoe.initial))).toBe(255_168);
  });

  it('plays cells and stops once a side has a line', () => {
    let position = tictactoe.parse('xx.oo....:x');
    expect(tictactoe.legalMoves(position)).toEqual(['2', '5', '6', '7', '8']);
    position = tictactoe.play(position, '2');
    expect(tictactoe.format(position)).toBe('xxxoo....:o');
    expect(tictactoe.legalMoves(position)).toEqual([]);
  });

  it('lets either side have started', () => {
    expect(tictactoe.format(tictactoe.parse('.........:o'))).toBe('.........:o');
    expect(tictactoe.legalMoves(tictactoe.parse('o........:x'))).toHaveLength(8);
  });

  it.each([
    ['', 'empty'],
    ['x........:X', 'capital side'],
    ['X........:o', 'capital cell'],
    ['x........', 'no side'],
    ['xx.......:o', 'too many x'],
    ['x........:x', 'x moved and is to move again'],
    ['xxxoo....:x', 'x won and is to move'],
    ['xxxooo...:o', 'both have lines'],
  ])('refuses %j (%s)', (start) => refuses(() => tictactoe.parse(start), 'invalid-position'));

  it('refuses taken cells and other spellings', () => {
    const position = tictactoe.parse('x........:o');
    for (const move of ['0', '9', '-1', '04', ' 4', '4.0']) refuses(() => tictactoe.play(position, move), 'illegal-move');
  });
});

describe('English checkers', () => {
  it('matches the published perft counts from the start', () => {
    const start = checkers.parse(checkers.initial);
    expect([1, 2, 3, 4, 5, 6, 7].map((depth) => perft(checkers, start, depth))).toEqual([7, 49, 302, 1469, 7361, 36768, 179740]);
  });

  it('opens with the seven black moves', () => {
    expect(checkers.legalMoves(checkers.parse(checkers.initial))).toEqual(['10-14', '10-15', '11-15', '11-16', '12-16', '9-13', '9-14']);
  });

  it('spells a jump with every landing square, so two paths to one square differ', () => {
    // The king takes all four men around it, clockwise or anticlockwise, and lands where it started.
    const position = checkers.parse('B:W6,7,14,15,28:BK18');
    expect(checkers.legalMoves(position)).toEqual(['18x11x2x9x18', '18x9x2x11x18']);
    expect(checkers.format(checkers.play(position, '18x9x2x11x18'))).toBe('W:W28:BK18');
  });

  it('forces a capture, but not the longest one', () => {
    expect(checkers.legalMoves(checkers.parse('B:W14,23,24:B9,19'))).toEqual(['19x26', '19x28', '9x18x27']);
  });

  it('crowns a man on the far row and ends its move there', () => {
    // As a king it could jump on over 27 to 24.
    const position = checkers.parse('B:W26,27:B22');
    expect(checkers.legalMoves(position)).toEqual(['22x31']);
    expect(checkers.format(checkers.play(position, '22x31'))).toBe('W:W27:BK31');
    expect(checkers.legalMoves(checkers.parse('W:W6:B10,K14'))).toEqual(['6-1', '6-2']);
    expect(checkers.format(checkers.play(checkers.parse('W:W6:B10,K14'), '6-1'))).toBe('B:WK1:B10,K14');
  });

  it('moves white men up the board and kings both ways', () => {
    expect(checkers.legalMoves(checkers.parse('W:W22,K14:B1'))).toEqual(['14-10', '14-17', '14-18', '14-9', '22-17', '22-18']);
  });

  it('writes pieces in ascending order, whatever order they came in', () => {
    expect(checkers.format(checkers.parse('B:BK22,16,12:WK28,27,24,18'))).toBe('B:W18,24,27,K28:B12,16,K22');
    expect(checkers.format(checkers.parse('W:W:B5'))).toBe('W:W:B5');
    expect(checkers.legalMoves(checkers.parse('W:W:B5'))).toEqual([]);
  });

  it.each([
    ['', 'empty'],
    ['B:W1:W2', 'one side twice'],
    ['B:W21:B33', 'square 33'],
    ['B:W21:B0', 'square 0'],
    ['B:W21:B01', 'leading zero'],
    ['B:W21:Bk5', 'lowercase king'],
    ['B:W21,21:B5', 'a square twice'],
    ['B:W21:B21', 'a square on both sides'],
    ['B:W2:B5', 'a white man on its crowning row'],
    ['B:W21:B30', 'a black man on its crowning row'],
    [`B:W${Array.from({ length: 13 }, (_, i) => i + 13).join(',')}:B1`, 'thirteen pieces'],
    ['B:W21:B5,', 'an empty item'],
  ])('refuses %j (%s)', (start) => refuses(() => checkers.parse(start), 'invalid-position'));

  it('refuses moves it would not generate', () => {
    const start = checkers.parse(checkers.initial);
    for (const move of ['9-14 ', '09-14', '9x14', '22-18', '1-5', '9-13x']) refuses(() => checkers.play(start, move), 'illegal-move');
    refuses(() => checkers.play(checkers.parse('B:W14,23,24:B9,19'), '9x18'), 'illegal-move');
  });
});

describe('chess', () => {
  it.each([
    ['the start', chess.initial, [20, 400, 8902]],
    ['Kiwipete', 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', [48, 2039]],
    ['position 3', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', [14, 191, 2812]],
    ['position 4', 'r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', [6, 264, 9467]],
    ['position 5', 'rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', [44, 1486]],
  ])('matches the published perft counts of %s', (_name, fen, counts) => {
    const position = chess.parse(fen);
    expect(counts.map((_, i) => perft(chess, position, i + 1))).toEqual(counts);
  });

  it('spells moves as lowercase UCI, castling as the king move and promotions with their piece', () => {
    expect(chess.legalMoves(chess.parse('4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1'))).toEqual(expect.arrayContaining(['e1c1', 'e1g1']));
    expect(chess.legalMoves(chess.parse('7k/P7/8/8/8/8/8/K7 w - - 0 1')).filter((move) => move.startsWith('a7'))).toEqual(['a7a8b', 'a7a8n', 'a7a8q', 'a7a8r']);
    for (const move of ['E2E4', 'e2-e4', 'e4', 'e7e8Q', 'e1h1']) refuses(() => chess.play(chess.initial, move), 'illegal-move');
  });

  it('keeps the en-passant square only while the capture is legal', () => {
    // After 1. e4 nothing can take on e3.
    expect(chess.play(chess.initial, 'e2e4')).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    expect(chess.parse('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    expect(chess.parse('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')).toContain(' e3 ');
    // A pawn could take, but the capture would leave its king in check along the fifth rank.
    expect(chess.parse('8/8/8/KPp4r/8/8/8/4k3 w - c6 0 2')).toBe('8/8/8/KPp4r/8/8/8/4k3 w - - 0 2');
  });

  it('keeps castling rights only where the king and rook stand', () => {
    expect(chess.parse('4k3/8/8/8/8/8/8/4K3 w KQkq - 0 1')).toBe('4k3/8/8/8/8/8/8/4K3 w - - 0 1');
    expect(chess.parse('r3k3/8/8/8/8/8/8/4K2R w KQkq - 3 9')).toBe('r3k3/8/8/8/8/8/8/4K2R w Kq - 3 9');
  });

  it('sets a hidden start up from the placement and the side to move only', () => {
    const set = 'r3k3/8/8/8/3pP3/8/8/4K2R b Kq - 0 1';
    for (const given of ['r3k3/8/8/8/3pP3/8/8/4K2R b - e3 7 30', 'r3k3/8/8/8/3pP3/8/8/4K2R b', ' r3k3/8/8/8/3pP3/8/8/4K2R  b KQkq - 0 1']) expect(chess.setup(given)).toBe(set);
    refuses(() => chess.setup('r3k3/8/8/8/8/8/8/4K2R'), 'invalid-position');
  });

  it.each([
    ['', 'empty'],
    ['8/8/8/8/8/8/8/4K3 w - - 0 1', 'no black king'],
    ['Pk6/8/8/8/8/8/8/4K3 w - - 0 1', 'a pawn on the last rank'],
    ['4k3/8/8/8/8/8/4q3/4K3 b - - 0 1', 'the side not to move in check'],
    ['4k3/8/8/8/3p4/8/8/4K3 b - e3 0 1', 'an en-passant square with no pawn behind it'],
    ['4k3/8/8/8/3pP3/8/4P3/4K3 b - e3 0 1', 'an en-passant square whose pawn could not have come from its start'],
  ])('refuses %j (%s)', (start) => refuses(() => chess.parse(start), 'invalid-position'));

  it('throws LockError, not the library error', () => {
    expect(() => chess.parse('not a fen')).toThrow(LockError);
  });
});
