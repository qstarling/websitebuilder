/**
 * The puzzle on a published page (`assets/puzzle-ui.<h>.js`), which the boot script imports when a locked block nears
 * the viewport. In recall mode the visitor plays the line from the lock's start, both sides; in hidden-start mode they
 * first set the position up (on the board, or typed), then play (puzzle.ts). With every move played (and the
 * passphrase, if the lock has one) they unlock: the key is derived from what they did and opens the content, which is
 * shown through the renderer's safe Markdown.
 */
import { checkHeader, loadRules, unlock } from '@portfolio-blog/puzzle-lock';
import { renderMarkdown, type LockData } from '@portfolio-blog/renderer';
import { addStyles } from './board.js';
import { el } from './dom.js';
import { Puzzle } from './puzzle.js';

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

/** Shows the decrypted Markdown in place of the puzzle, and moves focus to its heading. */
function reveal(block: HTMLElement, puzzle: Puzzle, data: LockData, markdown: string): void {
  const content = el('div', { class: 'pb-lock-content', tabindex: '-1' });
  const template = document.createElement('template');
  // The renderer escapes every piece of the text and checks every link; images are left out (text only).
  template.innerHTML = renderMarkdown(markdown, { basePath: data.basePath, warn() {}, textOnly: true });
  content.append(template.content);
  puzzle.element.replaceWith(content);
  block.setAttribute('data-pb-unlocked', '');
  const heading = content.querySelector<HTMLElement>('h1, h2, h3, h4, h5, h6');
  heading?.setAttribute('tabindex', '-1');
  (heading ?? content).focus();
  puzzle.say('Unlocked.');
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
    const puzzle: Puzzle = new Puzzle({ lock: data.lock, blockId: data.blockId, rules, open: async (attempt) => reveal(block, puzzle, data, await unlock(data.lock, attempt)) });
    if (note) note.replaceWith(puzzle.element, puzzle.status);
    else block.append(puzzle.element, puzzle.status);
  } catch (error) {
    console.warn('[pb-lock] This lock cannot be shown.', error);
    if (note) note.textContent = 'This content cannot be unlocked on this page.';
  }
}
