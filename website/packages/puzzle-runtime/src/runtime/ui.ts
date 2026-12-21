/**
 * The puzzle on a published page (`assets/puzzle-ui.<h>.js`), which the boot script imports when a locked block nears
 * the viewport. In recall mode the visitor plays the line from the lock's start, both sides; in hidden-start mode they
 * first set the position up (on the board, or typed), then play. With every move played (and the passphrase, if the
 * lock has one) they unlock: the key is derived from what they did and opens the content, which is shown through the
 * renderer's safe Markdown. Nothing on the page says whether a move is "right"; only the final decryption does, and
 * its failure never says which part was wrong.
 */
import { checkHeader, loadRules, unlock, type GameRules } from '@portfolio-blog/puzzle-lock';
import { renderMarkdown, type LockData } from '@portfolio-blog/renderer';
import { addStyles, createBoard, type Board } from './board.js';
import { button, el, radios, textForm } from './dom.js';
import { promotion, VIEWS, type GameView } from './games.js';

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n: number) => `${n} ${n === 1 ? 'move' : 'moves'}`;
const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.every((cell, i) => path[i] === cell);

/** For radio group names, which must be unique on the page. */
let mounted = 0;

/**
 * The block's lock data, or null when it is not in a shape this runtime knows. The lock's header is checked as
 * unlocking checks it, with its bounds, before any board is drawn from it.
 */
function readData(block: HTMLElement): LockData | null {
  try {
    const data = JSON.parse(block.querySelector('script.pb-lock-data')?.textContent ?? '') as Partial<LockData> | null;
    if (data?.version !== 1 || typeof data.blockId !== 'string' || typeof data.basePath !== 'string' || typeof data.lock !== 'object' || data.lock === null) return null;
    checkHeader(data.lock);
    return data as LockData;
  } catch {
    return null;
  }
}

class Puzzle {
  private readonly ui = el('div', { class: 'pb-lock-ui' });
  private readonly status = el('p', { class: 'pb-lock-status', role: 'status' });
  private readonly name = `pb-lock-${++mounted}`;
  private readonly view: GameView;
  private readonly plies: number;
  private readonly hidden: boolean;
  private board!: Board;
  /** The setup: pieces by cell, the side to move, and the piece the next pressed square gets ('' empties it). */
  private setup = new Map<string, string>();
  private turn: string;
  private brush: string;
  /** Playing: the canonical start, the positions after each move (the start first), and the cells selected so far. */
  private start = '';
  private positions: unknown[] = [];
  private moves: string[] = [];
  private path: string[] = [];
  private list?: HTMLOListElement;
  private choice?: HTMLElement;
  private unlockForm?: HTMLFormElement;
  private busy = false;

  constructor(private readonly block: HTMLElement, private readonly data: LockData, private readonly rules: GameRules) {
    this.view = VIEWS[data.lock.game];
    this.plies = data.lock.plies;
    this.hidden = data.lock.mode === 'hidden-start';
    this.turn = Object.keys(this.view.sides)[0]!;
    this.brush = Object.keys(this.view.pieces)[0]!;
  }

  /** Shows the puzzle in place of `note`; throws, leaving the note, if the lock's start is not a position. */
  mount(note: Element | null): void {
    if (this.hidden) this.showSetup();
    else this.showPlay(this.data.lock.start ?? '');
    if (note) note.replaceWith(this.ui, this.status);
    else this.block.append(this.ui, this.status);
  }

  private say(message: string): void {
    this.status.textContent = message;
  }

  private focusBoard(): void {
    this.board.element.querySelector<HTMLElement>('button[tabindex="0"]')?.focus();
  }

  // ---- Setting up (hidden-start mode) ----

  private showSetup(): void {
    const { view } = this;
    this.board = createBoard(view, this.data.lock.game, (cell) => this.place(cell), () => {});
    const brushes = { ...Object.fromEntries(Object.entries(view.pieces).map(([code, look]) => [code, capitalise(look.name)])), '': 'Empty square' };
    const sides = Object.fromEntries(Object.entries(view.sides).map(([code, side]) => [code, `${side} to move`]));
    const turn = radios('Side to move', `${this.name}-turn`, sides, this.turn, (side) => (this.turn = side));
    const typed = textForm('Position', 'Use this position', (text) => {
      try {
        const placement = view.read(this.rules.format(this.rules.setup(text.trim())));
        this.setup = new Map(placement.pieces);
        this.turn = placement.turn;
        turn.querySelector<HTMLInputElement>(`input[value="${placement.turn}"]`)!.checked = true;
        this.drawSetup();
        this.say('Position set.');
      } catch (error) {
        this.say(`That position cannot be used: ${(error as Error).message}`);
      }
    });
    this.ui.replaceChildren(
      el('p', { class: 'pb-lock-help' }, `Set up the position on the board (or type it), choose the side to move, then start playing.`),
      this.board.element,
      radios('Piece to place', `${this.name}-piece`, brushes, this.brush, (code) => (this.brush = code)),
      turn,
      typed,
      button('Start playing', () => this.play()),
    );
    this.drawSetup();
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
    let start: string;
    try {
      start = this.rules.format(this.rules.setup(this.view.compose({ pieces: this.setup, turn: this.turn })));
    } catch (error) {
      this.say(`This position cannot be played: ${(error as Error).message}`);
      return;
    }
    this.showPlay(start);
    this.focusBoard();
    this.say(this.plies === 0 ? 'Position set up. Unlock when ready.' : `Position set up. Play the ${count(this.plies)}.`);
  }

  // ---- Playing ----

  private showPlay(start: string): void {
    const { view, plies } = this;
    this.start = start;
    this.board = createBoard(view, this.data.lock.game, (cell) => this.press(cell), () => this.select([]));
    this.list = el('ol', { class: 'pb-lock-moves', 'aria-label': 'Moves played' });
    this.choice = el('div', { class: 'pb-lock-choice', role: 'group', 'aria-label': 'Promote to', hidden: '' });
    const typed = textForm(`Enter a move (like ${view.example})`, 'Play', (text, input) => {
      if (this.typed(view.normalise(text))) input.value = '';
    });
    const actions = el('div', { class: 'pb-lock-actions' }, button('Undo', () => this.undo()), button('Start over', () => this.startOver()));
    const both = this.hidden ? 'Now play' : 'Play';
    const help = plies === 0 ? 'Unlock when ready.' : `${both} the line's ${count(plies)}, for both sides, then unlock.`;
    this.unlockForm = this.createUnlockForm();
    this.ui.replaceChildren(el('p', { class: 'pb-lock-help' }, help), this.board.element, this.choice, this.list, typed, actions, this.unlockForm);
    this.reset();
  }

  private createUnlockForm(): HTMLFormElement {
    const passphrase = this.data.lock.secret === 'passphrase' ? el('input', { type: 'password', autocomplete: 'off' }) : undefined;
    const form = el('form', { class: 'pb-lock-unlock' }, ...(passphrase ? [el('label', {}, 'Passphrase ', passphrase)] : []), el('button', { type: 'submit' }, 'Unlock'));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.unlock(passphrase?.value);
    });
    return form;
  }

  private reset(): void {
    this.positions = [this.rules.parse(this.start)];
    this.moves = [];
    this.select([]);
  }

  private get current(): unknown {
    return this.positions[this.positions.length - 1];
  }

  private get full(): boolean {
    return this.moves.length >= this.plies;
  }

  /** The legal moves that go through the cells of `path` first. */
  private candidates(path: readonly string[]): string[] {
    return this.rules.legalMoves(this.current).filter((move) => startsWith(this.view.path(move), path));
  }

  private draw(): void {
    const targets = new Set(this.path.length === 0 ? [] : this.candidates(this.path).map((move) => this.view.path(move)[this.path.length]!));
    this.board.show(this.view.read(this.rules.format(this.current)), { selected: new Set(this.path), targets });
    this.list!.replaceChildren(...this.moves.map((move) => el('li', {}, move)));
  }

  private sayFull(): void {
    this.say(`All ${count(this.plies)} are played. Unlock, or undo a move.`);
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
    const refocus = this.choice!.contains(document.activeElement);
    this.positions.push(this.rules.play(this.current, move));
    this.moves.push(move);
    this.select([]);
    if (refocus) this.focusBoard();
    const done = this.full ? ` All ${count(this.plies)} played. ${this.data.lock.secret === 'passphrase' ? 'Enter the passphrase and unlock.' : 'Unlock when ready.'}` : '';
    const over = !this.full && this.rules.legalMoves(this.current).length === 0 ? ' The game is over before the line ends: undo or start over.' : '';
    this.say(`Move ${this.moves.length} of ${this.plies}: ${move}.${done}${over}`);
    if (this.full) this.unlockForm!.querySelector<HTMLElement>('input, button')!.focus();
  }

  private typed(move: string): boolean {
    if (this.full) {
      this.sayFull();
      return false;
    }
    if (!this.rules.legalMoves(this.current).includes(move)) {
      this.say(`“${move}” is not a legal move here.`);
      return false;
    }
    this.move(move);
    return true;
  }

  private undo(): void {
    const move = this.moves.pop();
    if (move === undefined) return this.say('No move to undo.');
    this.positions.pop();
    this.select([]);
    this.say(`Took back ${move}.`);
  }

  private startOver(): void {
    if (this.hidden) {
      this.showSetup();
      this.focusBoard();
    } else {
      this.reset();
    }
    this.say('Back to the start.');
  }

  // ---- Unlocking ----

  private async unlock(passphrase: string | undefined): Promise<void> {
    if (this.busy) return;
    if (!this.full) return this.say(`Play all ${count(this.plies)} first: ${this.moves.length} so far.`);
    this.busy = true;
    this.say('Unlocking…');
    const { blockId, lock } = this.data;
    try {
      // A copy: the visitor can still undo while the key is derived.
      const attempt = { blockId, moves: [...this.moves], ...(this.hidden ? { start: this.start } : {}), ...(lock.secret === 'passphrase' ? { passphrase } : {}) };
      this.reveal(await unlock(lock, attempt));
    } catch (error) {
      this.say(this.failure(error));
    } finally {
      this.busy = false;
    }
  }

  /** What went wrong, never which part of the attempt: a wrong line, start and passphrase read alike. */
  private failure(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'passphrase') return 'Enter the passphrase.';
    if (code !== 'wrong-solution') {
      console.warn('[pb-lock] This lock could not be opened.', error);
      return 'This content cannot be unlocked on this page.';
    }
    const parts = [this.hidden ? 'the position' : '', 'the moves', this.data.lock.secret === 'passphrase' ? 'the passphrase' : ''].filter(Boolean);
    return `That did not unlock it. Check ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')}, then try again.`;
  }

  private reveal(markdown: string): void {
    const content = el('div', { class: 'pb-lock-content', tabindex: '-1' });
    const template = document.createElement('template');
    // The renderer escapes every piece of the text and checks every link; images are left out (text only).
    template.innerHTML = renderMarkdown(markdown, { basePath: this.data.basePath, warn() {}, textOnly: true });
    content.append(template.content);
    this.ui.replaceWith(content);
    this.block.setAttribute('data-pb-unlocked', '');
    const heading = content.querySelector<HTMLElement>('h1, h2, h3, h4, h5, h6');
    heading?.setAttribute('tabindex', '-1');
    (heading ?? content).focus();
    this.say('Unlocked.');
  }
}

/** Turns a locked block into its puzzle, or says it cannot be unlocked when its lock is not one this runtime knows. */
export async function mount(block: HTMLElement): Promise<void> {
  const note = block.querySelector('.pb-lock-note');
  const data = readData(block);
  // Failing to load the rules is the boot script's to report (a reload may help); a lock that is not valid is not.
  const rules = data && (await loadRules(data.lock.game));
  try {
    if (!data || !rules) throw new Error('The lock data is not in a format this runtime knows.');
    addStyles();
    new Puzzle(block, data, rules).mount(note);
  } catch (error) {
    console.warn('[pb-lock] This lock cannot be shown.', error);
    if (note) note.textContent = 'This content cannot be unlocked on this page.';
  }
}
