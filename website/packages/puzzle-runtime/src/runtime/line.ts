/**
 * Playing a line on the board, which a published page's puzzle and the editor's lock panel share. In setup mode the
 * position is set up first (on the board, or typed) with the side to move; then the line is played from it, both
 * sides, with the mouse, the keyboard or typed moves, with Undo and Start over. A line has a set length (a lock's),
 * or, while the editor records one, any length up to `MAX_PLIES`. Every move comes from the rules' own list, so it is
 * in the canonical spelling the key is derived from.
 */
import type { Game, GameRules } from '@portfolio-blog/puzzle-lock';
import { createBoard, type Board } from './board.js';
import { button, el, radios, textForm } from './dom.js';
import { promotion, VIEWS, type GameView } from './games.js';

/** The most moves a lock's line has. */
export const MAX_PLIES = 80;

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const countMoves = (n: number) => `${n} ${n === 1 ? 'move' : 'moves'}`;
const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.every((cell, i) => path[i] === cell);

/** For radio group names, which must be unique on the page. */
let mounted = 0;

/** What the line tells the player, which depends on what it is for (unlocking, or recording a lock). */
export interface LineText {
  /** Above the board while setting up. */
  readonly setup: string;
  /** Above the board while playing. */
  readonly play: string;
  /** Announced when play starts after setting up. */
  readonly started: string;
  /** Added to the announcement of the line's last move: what to do next. */
  readonly next: string;
}

export interface LineOptions {
  readonly game: Game;
  readonly rules: GameRules;
  /** The canonical position play starts from; in setup mode, the position setting up starts with ('' for none). */
  readonly start: string;
  /** Whether the position is set up before playing. */
  readonly setup: boolean;
  /** How many moves the line has; left out while recording one. */
  readonly plies?: number;
  readonly text: LineText;
  /** Shown under the board while playing: the unlock form, say. */
  readonly controls?: readonly HTMLElement[];
  /** Announces a message: a move played, a position refused. */
  say(message: string): void;
  /** After every change: a move, an undo, starting over, starting to play. */
  changed?(): void;
  /** After the line's last move. */
  done?(): void;
}

export class LinePlayer {
  readonly element = el('div', { class: 'pb-lock-ui' });
  private readonly name = `pb-lock-${++mounted}`;
  private readonly view: GameView;
  private board!: Board;
  /** The setup: pieces by cell, the side to move, and the piece the next pressed square gets ('' empties it). */
  private setup = new Map<string, string>();
  private turn: string;
  private brush: string;
  /** Playing: the canonical start, the positions after each move (the start first), and the cells selected so far. */
  private origin = '';
  private positions: unknown[] = [];
  private played: string[] = [];
  private path: string[] = [];
  private list?: HTMLOListElement;
  private choice?: HTMLElement;

  /** Shows the setup or the board; throws if `start` is not a position the rules accept. */
  constructor(private readonly options: LineOptions) {
    this.view = VIEWS[options.game];
    const initial = options.setup && options.start !== '' ? this.view.read(options.start) : undefined;
    this.setup = new Map(initial?.pieces);
    this.turn = initial?.turn ?? Object.keys(this.view.sides)[0]!;
    this.brush = Object.keys(this.view.pieces)[0]!;
    if (options.setup) this.showSetup();
    else this.showPlay(options.start);
  }

  /** Whether the position is set up and the line is being played. */
  get playing(): boolean {
    return this.positions.length > 0;
  }

  /** The canonical position the line starts from, once playing. */
  get start(): string {
    return this.origin;
  }

  get moves(): readonly string[] {
    return this.played;
  }

  /** Whether every move of the line is played. */
  get full(): boolean {
    return this.played.length >= (this.options.plies ?? MAX_PLIES);
  }

  focusBoard(): void {
    this.board.element.querySelector<HTMLElement>('button[tabindex="0"]')?.focus();
  }

  private say(message: string): void {
    this.options.say(message);
  }

  private get plies(): string {
    return this.options.plies === undefined ? '' : ` of ${this.options.plies}`;
  }

  // ---- Setting up ----

  private showSetup(): void {
    const { view, options } = this;
    this.positions = [];
    this.board = createBoard(view, options.game, (cell) => this.place(cell), () => {});
    const brushes = { ...Object.fromEntries(Object.entries(view.pieces).map(([code, look]) => [code, capitalise(look.name)])), '': 'Empty square' };
    const sides = Object.fromEntries(Object.entries(view.sides).map(([code, side]) => [code, `${side} to move`]));
    const turn = radios('Side to move', `${this.name}-turn`, sides, this.turn, (side) => (this.turn = side));
    const typed = textForm('Position', 'Use this position', (text) => {
      try {
        const placement = view.read(options.rules.format(options.rules.setup(text.trim())));
        this.setup = new Map(placement.pieces);
        this.turn = placement.turn;
        turn.querySelector<HTMLInputElement>(`input[value="${placement.turn}"]`)!.checked = true;
        this.drawSetup();
        this.say('Position set.');
      } catch (error) {
        this.say(`That position cannot be used: ${(error as Error).message}`);
      }
    });
    this.element.replaceChildren(
      el('p', { class: 'pb-lock-help' }, options.text.setup),
      this.board.element,
      radios('Piece to place', `${this.name}-piece`, brushes, this.brush, (code) => (this.brush = code)),
      turn,
      typed,
      button('Start playing', () => this.play()),
    );
    this.drawSetup();
    options.changed?.();
  }

  private drawSetup(): void {
    this.board.show({ pieces: this.setup, turn: this.turn }, { selected: new Set(), targets: new Set() });
  }

  private place(cell: string): void {
    if (this.brush === '' || this.setup.get(cell) === this.brush) this.setup.delete(cell);
    else this.setup.set(cell, this.brush);
    this.drawSetup();
    this.say(`${this.view.cellName(cell)}: ${this.view.pieces[this.setup.get(cell) ?? '']?.name ?? 'empty'}.`);
  }

  private play(): void {
    const { rules } = this.options;
    let start: string;
    try {
      start = rules.format(rules.setup(this.view.compose({ pieces: this.setup, turn: this.turn })));
    } catch (error) {
      this.say(`This position cannot be played: ${(error as Error).message}`);
      return;
    }
    this.showPlay(start);
    this.focusBoard();
    this.say(this.options.text.started);
  }

  // ---- Playing ----

  private showPlay(start: string): void {
    const { view, options } = this;
    this.origin = start;
    this.board = createBoard(view, options.game, (cell) => this.press(cell), () => this.select([]));
    this.list = el('ol', { class: 'pb-lock-moves', 'aria-label': 'Moves played' });
    this.choice = el('div', { class: 'pb-lock-choice', role: 'group', 'aria-label': 'Promote to', hidden: '' });
    const typed = textForm(`Enter a move (like ${view.example})`, 'Play', (text, input) => {
      if (this.typed(view.normalise(text))) input.value = '';
    });
    const actions = el('div', { class: 'pb-lock-actions' }, button('Undo', () => this.undo()), button('Start over', () => this.startOver()));
    this.element.replaceChildren(el('p', { class: 'pb-lock-help' }, options.text.play), this.board.element, this.choice, this.list, typed, actions, ...(options.controls ?? []));
    this.reset();
  }

  private reset(): void {
    this.positions = [this.options.rules.parse(this.origin)];
    this.played = [];
    this.select([]);
    this.options.changed?.();
  }

  private get current(): unknown {
    return this.positions[this.positions.length - 1];
  }

  /** The legal moves that go through the cells of `path` first. */
  private candidates(path: readonly string[]): string[] {
    return this.options.rules.legalMoves(this.current).filter((move) => startsWith(this.view.path(move), path));
  }

  private draw(): void {
    const targets = new Set(this.path.length === 0 ? [] : this.candidates(this.path).map((move) => this.view.path(move)[this.path.length]!));
    this.board.show(this.view.read(this.options.rules.format(this.current)), { selected: new Set(this.path), targets });
    this.list!.replaceChildren(...this.played.map((move) => el('li', {}, move)));
  }

  private sayFull(): void {
    this.say(this.options.plies === undefined ? `A line has at most ${countMoves(MAX_PLIES)}.` : `All ${countMoves(this.options.plies)} are played. Undo a move to change it.`);
  }

  private press(cell: string): void {
    if (this.full) return this.sayFull();
    const extended = [...this.path, cell];
    if (this.candidates(extended).length > 0) return this.select(extended);
    if (this.path.length === 1 && this.path[0] === cell) return this.select([]);
    if (this.candidates([cell]).length > 0) return this.select([cell]);
    const nothing = this.path.length > 0 ? 'That is not a legal move.' : `No move starts on ${this.view.cellName(cell)}.`;
    this.select([]);
    this.say(nothing);
  }

  /** Selects the cells of `path`, playing the move once it is the only one they lead to, or asking which if several. */
  private select(path: string[]): void {
    this.choice!.hidden = true;
    const candidates = this.candidates(path);
    if (path.length > 0 && candidates.every((move) => this.view.path(move).length === path.length)) {
      if (candidates.length === 1) return this.move(candidates[0]!);
      return this.choose(candidates);
    }
    this.path = path;
    this.draw();
  }

  /** Asks which of `moves`, which go through the same cells, to play: a promotion's piece. */
  private choose(moves: readonly string[]): void {
    const choice = this.choice!;
    choice.replaceChildren(...moves.map((move) => button(capitalise(promotion(move)), () => this.move(move))), button('Cancel', () => {
      this.select([]);
      this.focusBoard();
    }));
    choice.hidden = false;
    choice.querySelector('button')!.focus();
    this.say('Choose the piece to promote to.');
  }

  private move(move: string): void {
    const { rules, plies, text } = this.options;
    const refocus = this.choice!.contains(document.activeElement);
    this.positions.push(rules.play(this.current, move));
    this.played.push(move);
    this.select([]);
    if (refocus) this.focusBoard();
    const last = plies !== undefined && this.full;
    const done = last ? ` All ${countMoves(plies)} played. ${text.next}` : '';
    const over = !this.full && rules.legalMoves(this.current).length === 0 ? ` The game is over${plies === undefined ? '' : ' before the line ends: undo or start over'}.` : '';
    this.say(`Move ${this.played.length}${this.plies}: ${move}.${done}${over}`);
    this.options.changed?.();
    if (last) this.options.done?.();
  }

  private typed(move: string): boolean {
    if (this.full) {
      this.sayFull();
      return false;
    }
    if (!this.options.rules.legalMoves(this.current).includes(move)) {
      this.say(`“${move}” is not a legal move here.`);
      return false;
    }
    this.move(move);
    return true;
  }

  private undo(): void {
    const move = this.played.pop();
    if (move === undefined) return this.say('No move to undo.');
    this.positions.pop();
    this.select([]);
    this.say(`Took back ${move}.`);
    this.options.changed?.();
  }

  private startOver(): void {
    if (this.options.setup) {
      this.showSetup();
      this.focusBoard();
    } else {
      this.reset();
    }
    this.say('Back to the start.');
  }
}
