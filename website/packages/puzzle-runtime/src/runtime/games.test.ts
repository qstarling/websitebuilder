import { GAMES, loadRules } from '@portfolio-blog/puzzle-lock';
import { describe, expect, it } from 'vitest';
import { promotion, VIEWS } from './games.js';

describe('game views', () => {
  it.each(GAMES)('read and compose %s positions as the rules spell them, and name every move by its cells', async (game) => {
    const rules = await loadRules(game);
    const view = VIEWS[game];
    const ids = new Set(view.cells.map((cell) => cell.id));
    let position = rules.parse(rules.initial);
    for (let ply = 0; ply < 12; ply++) {
      const text = rules.format(position);
      const placement = view.read(text);
      expect(rules.format(rules.setup(view.compose(placement))), text).toBe(rules.format(rules.setup(text)));
      for (const cell of placement.pieces.keys()) expect(ids.has(cell)).toBe(true);
      const moves = rules.legalMoves(position);
      if (moves.length === 0) break;
      for (const move of moves) for (const cell of view.path(move)) expect(ids.has(cell), `${move} ${cell}`).toBe(true);
      position = rules.play(position, moves[ply % moves.length]!);
    }
  });

  it('lay their cells out as the boards are drawn', () => {
    expect(VIEWS.tictactoe.cells).toHaveLength(9);
    expect(VIEWS.checkers.cells.map((cell) => cell.id)).toEqual(Array.from({ length: 32 }, (_, i) => String(i + 1)));
    expect(VIEWS.checkers.cells.slice(0, 5)).toEqual([{ id: '1', row: 0, col: 1 }, { id: '2', row: 0, col: 3 }, { id: '3', row: 0, col: 5 }, { id: '4', row: 0, col: 7 }, { id: '5', row: 1, col: 0 }]);
    expect(VIEWS.chess.cells[0]).toEqual({ id: 'a8', row: 0, col: 0 });
    expect(VIEWS.chess.cells[63]).toEqual({ id: 'h1', row: 7, col: 7 });
  });

  it('read pieces with their names', () => {
    const checkers = VIEWS.checkers.read('B:W18,K28:BK22,12');
    expect([...checkers.pieces].map(([cell, piece]) => `${cell} ${VIEWS.checkers.pieces[piece]!.name}`)).toEqual(['18 white man', '28 white king', '22 black king', '12 black man']);
    expect(VIEWS.chess.pieces.n).toEqual({ name: 'black knight', glyph: '♞' });
    expect(VIEWS.chess.read('8/8/8/8/4N3/8/8/8 b - - 0 1')).toEqual({ pieces: new Map([['e4', 'N']]), turn: 'b' });
    expect(VIEWS.tictactoe.read('x...o....:o')).toEqual({ pieces: new Map([['0', 'x'], ['4', 'o']]), turn: 'o' });
  });

  it('compose a setup in each game\'s notation', () => {
    expect(VIEWS.chess.compose({ pieces: new Map([['a8', 'k'], ['e7', 'P'], ['a1', 'K']]), turn: 'w' })).toBe('k7/4P3/8/8/8/8/8/K7 w');
    expect(VIEWS.checkers.compose({ pieces: new Map([['18', 'B'], ['6', 'w']]), turn: 'B' })).toBe('B:W6:BK18');
    expect(VIEWS.tictactoe.compose({ pieces: new Map([['8', 'o']]), turn: 'x' })).toBe('........o:x');
  });

  it('normalise typed moves and name promotions', () => {
    expect(VIEWS.chess.normalise(' E7E8Q ')).toBe('e7e8q');
    expect(VIEWS.checkers.normalise('18 X 11')).toBe('18x11');
    expect(VIEWS.tictactoe.normalise(' 4 ')).toBe('4');
    expect(VIEWS.checkers.path('18x11x2')).toEqual(['18', '11', '2']);
    expect(VIEWS.chess.path('e7e8n')).toEqual(['e7', 'e8']);
    expect(promotion('e7e8n')).toBe('knight');
    expect(promotion('e2e4')).toBe('e2e4');
  });
});
