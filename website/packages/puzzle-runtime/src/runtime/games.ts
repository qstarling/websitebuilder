/**
 * How each game looks on the board: its cells, its pieces and their names, how a position's text reads as pieces
 * and back, and which cells a move goes through. The rules themselves (legal moves, canonical spelling) are
 * puzzle-lock's; this only maps them to what a visitor sees, selects and hears.
 */
import type { Game } from '@portfolio-blog/puzzle-lock';

/** A cell a piece can stand on. `id` is how moves name it: `4`, `15`, `e4`. */
export interface Cell {
  readonly id: string;
  readonly row: number;
  readonly col: number;
}

export interface PieceLook {
  /** For screen readers: "white knight", "black king", "X". */
  readonly name: string;
  /** Shown on the square; empty for a plain checkers man, which is drawn as a disc. */
  readonly glyph: string;
  /** Checkers pieces are discs: dark or light. */
  readonly disc?: 'dark' | 'light';
}

/** What is on the board: pieces by cell id, and the side to move. */
export interface Placement {
  readonly pieces: ReadonlyMap<string, string>;
  readonly turn: string;
}

export interface GameView {
  readonly name: string;
  readonly size: number;
  readonly cells: readonly Cell[];
  /** Piece codes, in the order the setup offers them. */
  readonly pieces: Readonly<Record<string, PieceLook>>;
  /** Side codes to the names a visitor chooses from. */
  readonly sides: Readonly<Record<string, string>>;
  /** An example move, for the typed-move field. */
  readonly example: string;
  cellName(id: string): string;
  /** The pieces and side to move of a position in its canonical text. */
  read(position: string): Placement;
  /** A start position from a placement; puzzle-lock's `setup` makes it canonical. */
  compose(placement: Placement): string;
  /** The cells a move goes through, in order: what the visitor selects to play it. */
  path(move: string): string[];
  /** A move as the visitor typed it, in canonical spelling if it can be. */
  normalise(typed: string): string;
}

const grid = (size: number, id: (row: number, col: number) => string | null): Cell[] =>
  Array.from({ length: size * size }, (_, i) => ({ row: Math.floor(i / size), col: i % size, id: id(Math.floor(i / size), i % size) }))
    .filter((cell): cell is Cell => cell.id !== null);

const tictactoe: GameView = {
  name: 'tic-tac-toe',
  size: 3,
  cells: grid(3, (row, col) => String(row * 3 + col)),
  pieces: { x: { name: 'X', glyph: 'X' }, o: { name: 'O', glyph: 'O' } },
  sides: { x: 'X', o: 'O' },
  example: '4',
  cellName: (id) => `cell ${id}`,
  read(position) {
    const [cells = '', turn = 'x'] = position.split(':');
    return { pieces: new Map([...cells].flatMap((piece, i) => (piece === '.' ? [] : [[String(i), piece]]))), turn };
  },
  compose: ({ pieces, turn }) => `${Array.from({ length: 9 }, (_, i) => pieces.get(String(i)) ?? '.').join('')}:${turn}`,
  path: (move) => [move],
  normalise: (typed) => typed.trim(),
};

/** PDN square n of English checkers: rows of four dark squares, the first row starting on the second column. */
const checkersSquare = (row: number, col: number): string | null => ((row + col) % 2 === 1 ? String(row * 4 + Math.floor(col / 2) + 1) : null);

const checkers: GameView = {
  name: 'checkers',
  size: 8,
  cells: grid(8, checkersSquare),
  pieces: {
    b: { name: 'black man', glyph: '', disc: 'dark' },
    B: { name: 'black king', glyph: 'K', disc: 'dark' },
    w: { name: 'white man', glyph: '', disc: 'light' },
    W: { name: 'white king', glyph: 'K', disc: 'light' },
  },
  sides: { B: 'Black', W: 'White' },
  example: '11-15',
  cellName: (id) => `square ${id}`,
  read(position) {
    const [turn = 'B', ...lists] = position.split(':');
    const pieces = new Map<string, string>();
    for (const list of lists) {
      const side = list[0] ?? 'B';
      for (const piece of list.slice(1).split(',').filter(Boolean)) {
        const king = piece.startsWith('K');
        pieces.set(king ? piece.slice(1) : piece, king ? side : side.toLowerCase());
      }
    }
    return { pieces, turn };
  },
  compose({ pieces, turn }) {
    const list = (side: string) => [...pieces].filter(([, piece]) => piece.toUpperCase() === side).map(([square, piece]) => `${piece === side ? 'K' : ''}${square}`).join(',');
    return `${turn}:W${list('W')}:B${list('B')}`;
  },
  path: (move) => move.split(/[-x]/),
  normalise: (typed) => typed.replace(/\s+/g, '').toLowerCase(),
};

const FILES = 'abcdefgh';
const CHESS_NAMES: Record<string, string> = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
// Text presentation, so no platform shows the pawn as an emoji.
const CHESS_GLYPHS: Record<string, string> = { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙', k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟\uFE0E' };

const chess: GameView = {
  name: 'chess',
  size: 8,
  cells: grid(8, (row, col) => `${FILES[col]}${8 - row}`),
  pieces: Object.fromEntries(Object.entries(CHESS_GLYPHS).map(([code, glyph]) => [code, { name: `${code === code.toUpperCase() ? 'white' : 'black'} ${CHESS_NAMES[code.toLowerCase()]}`, glyph }])),
  sides: { w: 'White', b: 'Black' },
  example: 'e2e4',
  cellName: (id) => id,
  read(position) {
    const [board = '', turn = 'w'] = position.split(' ');
    const pieces = new Map<string, string>();
    board.split('/').forEach((rank, row) => {
      let col = 0;
      for (const char of rank) {
        if (/\d/.test(char)) col += Number(char);
        else pieces.set(`${FILES[col++]}${8 - row}`, char);
      }
    });
    return { pieces, turn };
  },
  compose({ pieces, turn }) {
    const rank = (row: number) => Array.from(FILES, (file) => pieces.get(`${file}${8 - row}`) ?? '1').join('').replace(/1+/g, (run) => String(run.length));
    return `${Array.from({ length: 8 }, (_, row) => rank(row)).join('/')} ${turn}`;
  },
  path: (move) => [move.slice(0, 2), move.slice(2, 4)],
  normalise: (typed) => typed.trim().toLowerCase(),
};

export const VIEWS: Readonly<Record<Game, GameView>> = { tictactoe, checkers, chess };

/** What a promotion move turns the pawn into: "queen". Only chess moves have a fifth letter. */
export const promotion = (move: string): string => CHESS_NAMES[move[4] ?? ''] ?? move;
