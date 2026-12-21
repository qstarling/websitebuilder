/**
 * The board: a `role="grid"` of squares, each a button named for screen readers ("e4, white knight, selected"), with
 * one tab stop that the arrow keys, Home and End move (a roving tabindex). Enter or Space presses the focused square;
 * Escape cancels a selection. Selected squares and the squares a selected piece can reach are marked by outline and
 * a ring as well as colour.
 */
import { el } from './dom.js';
import type { Cell, GameView, Placement } from './games.js';

export interface Marks {
  readonly selected: ReadonlySet<string>;
  readonly targets: ReadonlySet<string>;
}

export interface Board {
  readonly element: HTMLElement;
  show(placement: Placement, marks: Marks): void;
}

const ACCENT = '#1d4ed8';
/**
 * The board's and the controls' CSS, without specificity so a page's own rules win. Squares are at least 24px; marks
 * are outline and a ring as well as colour. Published pages keep their CSS inline already, so this adds no policy.
 */
const CSS = [
  '.pb-lock-ui { display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; }',
  '.pb-lock-board { display: flex; flex-direction: column; width: min(100%, 24rem); border: 2px solid #333; }',
  '.pb-lock-board[data-game="tictactoe"] { width: min(100%, 12rem); }',
  '.pb-lock-row { display: flex; }',
  '.pb-lock-cell { flex: 1 1 0; min-width: 24px; aspect-ratio: 1; background: #f0d9b5; }',
  '.pb-lock-cell[data-dark] { background: #b58863; }',
  '.pb-lock-board[data-game="tictactoe"] .pb-lock-cell { background: #fff; outline: 1px solid #333; }',
  '.pb-lock-square { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; padding: 0; border: 0; background: transparent; color: #111; font: inherit; font-size: clamp(1rem, 5vw, 1.75rem); line-height: 1; cursor: pointer; }',
  '.pb-lock-square:focus-visible { outline: 3px solid #111; outline-offset: -3px; box-shadow: inset 0 0 0 6px #fff; }',
  `.pb-lock-square[data-selected] { box-shadow: inset 0 0 0 4px ${ACCENT}; }`,
  `.pb-lock-square[data-target]::after { content: ""; position: absolute; width: 30%; height: 30%; border: 3px solid ${ACCENT}; border-radius: 50%; background: #fff; }`,
  '.pb-lock-disc { display: flex; align-items: center; justify-content: center; width: 72%; height: 72%; border-radius: 50%; font-size: 0.7em; font-weight: 700; }',
  '.pb-lock-disc[data-tone="dark"] { background: #111; color: #fff; }',
  '.pb-lock-disc[data-tone="light"] { border: 2px solid #111; background: #fff; color: #111; }',
  '.pb-lock-ui fieldset { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; margin: 0; padding: 0.5rem; border: 1px solid #767676; }',
  ':is(.pb-lock-ui form, .pb-lock-actions, .pb-lock-choice) { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }',
  '.pb-lock-moves { display: flex; flex-wrap: wrap; gap: 0 1.75rem; margin: 0; padding-left: 1.5rem; }',
  ':is(.pb-lock-moves, .pb-lock-status):empty { display: none; }',
].map((rule) => rule.replace(/^([^{]+?)((?:::after)?) \{/, ':where($1)$2 {')).join('\n');

/** Adds the board's CSS to the page, once. */
export function addStyles(): void {
  if (document.querySelector('style[data-pb-lock]')) return;
  document.head.append(el('style', { 'data-pb-lock': '' }, CSS));
}

const KEYS: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

/** The cell an arrow key moves to from `from`: the next one along the row, or the nearest in the next row. */
function step(cells: readonly Cell[], from: Cell, [rows, cols]: [number, number]): Cell | undefined {
  if (rows === 0) {
    const along = cells.filter((cell) => cell.row === from.row && Math.sign(cell.col - from.col) === cols);
    return along.sort((a, b) => Math.abs(a.col - from.col) - Math.abs(b.col - from.col))[0];
  }
  const next = cells.filter((cell) => cell.row === from.row + rows);
  return next.sort((a, b) => Math.abs(a.col - from.col) - Math.abs(b.col - from.col) || b.col - a.col)[0];
}

export function createBoard(view: GameView, game: string, press: (cell: string) => void, cancel: () => void): Board {
  const buttons = new Map<string, HTMLButtonElement>();
  const element = el('div', { class: 'pb-lock-board', role: 'grid', 'aria-label': `${view.name} board`, 'data-game': game });
  for (let row = 0; row < view.size; row++) {
    const line = el('div', { class: 'pb-lock-row', role: 'row' });
    for (let col = 0; col < view.size; col++) {
      const cell = view.cells.find((candidate) => candidate.row === row && candidate.col === col);
      const square = el('div', { class: 'pb-lock-cell', role: 'gridcell', 'data-dark': (row + col) % 2 === 1 && game !== 'tictactoe' ? '' : undefined });
      if (cell) {
        const target = el('button', { type: 'button', class: 'pb-lock-square', tabindex: buttons.size === 0 ? '0' : '-1' });
        target.addEventListener('click', () => press(cell.id));
        target.addEventListener('focus', () => buttons.forEach((other) => other.setAttribute('tabindex', other === target ? '0' : '-1')));
        buttons.set(cell.id, target);
        square.append(target);
      }
      line.append(square);
    }
    element.append(line);
  }
  element.addEventListener('keydown', (event) => {
    const from = view.cells.find((cell) => buttons.get(cell.id) === document.activeElement);
    if (!from) return;
    const row = view.cells.filter((cell) => cell.row === from.row);
    const to = event.key === 'Home' ? row[0] : event.key === 'End' ? row[row.length - 1] : KEYS[event.key] && step(view.cells, from, KEYS[event.key]);
    if (event.key === 'Escape') cancel();
    else if (!to) return;
    else buttons.get(to.id)!.focus();
    event.preventDefault();
  });
  return {
    element,
    show({ pieces }, { selected, targets }) {
      for (const [id, target] of buttons) {
        const look = view.pieces[pieces.get(id) ?? ''];
        const state = [selected.has(id) ? 'selected' : '', targets.has(id) ? 'a move here' : ''].filter(Boolean);
        target.setAttribute('aria-label', [view.cellName(id), look?.name ?? 'empty', ...state].join(', '));
        target.toggleAttribute('data-selected', selected.has(id));
        target.toggleAttribute('data-target', targets.has(id));
        const piece = look && el('span', { class: look.disc ? 'pb-lock-disc' : 'pb-lock-piece', 'data-tone': look.disc, 'aria-hidden': 'true' }, look.glyph);
        target.replaceChildren(...(piece ? [piece] : []));
      }
    },
  };
}
