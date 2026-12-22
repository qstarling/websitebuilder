/**
 * A lock's puzzle: its line played on the board (line.ts), set up first in hidden-start mode, and the passphrase if
 * it has one, then Unlock, which hands the attempt to `open`. A published page opens the content and shows it
 * (ui.ts); the editor's lock dialog opens it to edit (`@portfolio-blog/puzzle-runtime/puzzle`). Nothing says whether a
 * move is "right"; only decryption does, and a failure never says which part was wrong.
 */
import { LockError, type Attempt, type GameRules, type LockHeader } from '@portfolio-blog/puzzle-lock';
import { el } from './dom.js';
import { countMoves, LinePlayer } from './line.js';

export { addStyles } from './board.js';
export { LinePlayer, type LineOptions, type LineText } from './line.js';

export interface PuzzleOptions {
  /** The lock's header, checked (`checkHeader`). */
  readonly lock: LockHeader;
  readonly blockId: string;
  readonly rules: GameRules;
  /** Opens the lock with what was played; rejects with puzzle-lock's `LockError` when it does not open. */
  open(attempt: Attempt): Promise<void>;
}

export class Puzzle {
  readonly status = el('p', { class: 'pb-lock-status', role: 'status' });
  private readonly line: LinePlayer;
  private readonly passphrase?: HTMLInputElement;
  private readonly form: HTMLFormElement;
  private busy = false;

  /** Throws if a recall lock's start is not a position its game accepts. */
  constructor(private readonly options: PuzzleOptions) {
    const { lock, rules } = options;
    const hidden = lock.mode === 'hidden-start';
    if (lock.secret === 'passphrase') this.passphrase = el('input', { type: 'password', autocomplete: 'off' });
    this.form = el('form', { class: 'pb-lock-unlock' }, ...(this.passphrase ? [el('label', {}, 'Passphrase ', this.passphrase)] : []), el('button', { type: 'submit' }, 'Unlock'));
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.unlock();
    });
    const play = lock.plies === 0 ? 'Unlock when ready.' : `${hidden ? 'Now play' : 'Play'} the line's ${countMoves(lock.plies)}, for both sides, then unlock.`;
    this.line = new LinePlayer({
      game: lock.game,
      rules,
      start: hidden ? '' : (lock.start ?? ''),
      setup: hidden,
      plies: lock.plies,
      text: {
        setup: 'Set up the position on the board (or type it), choose the side to move, then start playing.',
        play,
        started: lock.plies === 0 ? 'Position set up. Unlock when ready.' : `Position set up. Play the ${countMoves(lock.plies)}.`,
        next: this.passphrase ? 'Enter the passphrase and unlock.' : 'Unlock when ready.',
      },
      controls: [this.form],
      say: (message) => this.say(message),
      done: () => this.form.querySelector<HTMLElement>('input, button')!.focus(),
    });
  }

  /** The setup or the board, and its controls. */
  get element(): HTMLElement {
    return this.line.element;
  }

  say(message: string): void {
    this.status.textContent = message;
  }

  private unlock(): Promise<void> {
    const { lock, blockId } = this.options;
    if (!this.line.full) {
      this.say(`Play all ${countMoves(lock.plies)} first: ${this.line.moves.length} so far.`);
      return Promise.resolve();
    }
    // A copy: the player can still undo while the key is derived.
    const passphrase = this.passphrase ? { passphrase: this.passphrase.value } : {};
    return this.submit({ blockId, moves: [...this.line.moves], ...(lock.mode === 'hidden-start' ? { start: this.line.start } : {}), ...passphrase });
  }

  /** Opens the lock with `attempt`, saying why when it does not: what Unlock does, or an attempt made elsewhere. */
  async submit(attempt: Attempt): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.say('Unlocking…');
    try {
      await this.options.open(attempt);
    } catch (error) {
      this.say(this.failure(error));
    } finally {
      this.busy = false;
    }
  }

  /** What went wrong, never which part of the attempt: a wrong line, start and passphrase read alike. */
  private failure(error: unknown): string {
    const { lock } = this.options;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'passphrase') return 'Enter the passphrase.';
    if (code !== 'wrong-solution') {
      // A LockError's message can quote the attempt (a move, a position): only its code is logged.
      console.warn('[pb-lock] This lock could not be opened.', error instanceof LockError ? error.code : error);
      return 'This content cannot be unlocked on this page.';
    }
    const parts = [lock.mode === 'hidden-start' ? 'the position' : '', 'the moves', lock.secret === 'passphrase' ? 'the passphrase' : ''].filter(Boolean);
    return `That did not unlock it. Check ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')}, then try again.`;
  }
}
