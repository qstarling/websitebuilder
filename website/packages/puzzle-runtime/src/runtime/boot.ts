/**
 * The boot script pages with a locked block load (`assets/puzzle-boot.<h>.js`, as `<script type="module">`). It is
 * tiny: it checks the page can derive keys at all, since WebCrypto exists only in a secure context (HTTPS, or
 * localhost), and imports the puzzle (`puzzle-ui`, then the one game's rules it needs) only once a block is within
 * 200px of the viewport. Without JavaScript, or where it cannot run, the block keeps its public text and a note.
 */

/** The puzzle's file name, next to this one; the build writes it in. */
declare const __PUZZLE_UI__: string;

interface Ui {
  mount(block: HTMLElement): Promise<void>;
}

function note(block: HTMLElement, text: string): void {
  const element = block.querySelector('.pb-lock-note');
  if (element) element.textContent = text;
}

function boot(): void {
  const blocks = [...document.querySelectorAll<HTMLElement>('[data-pb-lock]')];
  if (blocks.length === 0) return;
  if (!window.isSecureContext || !globalThis.crypto?.subtle) {
    for (const block of blocks) note(block, 'This content can only be unlocked when the page is opened over HTTPS.');
    return;
  }
  let ui: Promise<Ui> | undefined;
  const start = (block: HTMLElement): void => {
    ui ??= import(new URL(__PUZZLE_UI__, import.meta.url).href) as Promise<Ui>;
    ui.then((module) => module.mount(block)).catch((error: unknown) => {
      console.warn('[pb-lock] The puzzle could not be loaded.', error);
      note(block, 'The puzzle could not be loaded. Reload the page to try again.');
    });
  };
  for (const block of blocks) note(block, 'Loading the puzzle…');
  if (!('IntersectionObserver' in window)) return blocks.forEach(start);
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      start(entry.target as HTMLElement);
    }
  }, { rootMargin: '200px' });
  for (const block of blocks) observer.observe(block);
}

boot();
