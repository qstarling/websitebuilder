/**
 * The boot script published pages with a 3D scene load (`assets/scene-boot.<h>.js`, as `<script type="module">`).
 * It is tiny and does three things: checks the browser can show a scene at all, waits until one is within 200px of
 * the viewport (or, for `load: 'interaction'`, until its "View in 3D" button is pressed), and only then imports the
 * viewer, which holds three.js. Anything missing leaves the static markup: the poster and the list of hotspots.
 */

/** The viewer's file name, next to this one; the build writes it in. */
declare const __SCENE_VIEWER__: string;

interface Viewer {
  mount(figure: HTMLElement): void;
}

/** Whether this page may compile Wasm: a CSP without 'wasm-unsafe-eval' refuses even the smallest module. */
function wasmAllowed(): boolean {
  try {
    new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    return true;
  } catch {
    return false;
  }
}

function boot(): void {
  const figures = document.querySelectorAll<HTMLElement>('[data-pb-scene]');
  if (figures.length === 0) return;
  if (!('IntersectionObserver' in window) || typeof WebGL2RenderingContext !== 'function' || typeof WebAssembly !== 'object') return;
  if (!wasmAllowed()) {
    console.warn("[pb-scene] Showing the 3D scenes on this page as images and lists: its Content Security Policy needs script-src 'wasm-unsafe-eval'.");
    return;
  }
  let viewer: Promise<Viewer> | undefined;
  const start = (figure: HTMLElement): void => {
    viewer ??= import(new URL(__SCENE_VIEWER__, import.meta.url).href) as Promise<Viewer>;
    viewer.then((module) => module.mount(figure)).catch((error: unknown) => {
      console.warn('[pb-scene] The 3D viewer could not be loaded.', error);
    });
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      start(entry.target as HTMLElement);
    }
  }, { rootMargin: '200px' });
  for (const figure of figures) {
    if (figure.dataset.pbLoad !== 'interaction') {
      observer.observe(figure);
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pb-scene-load';
    button.textContent = 'View in 3D';
    button.addEventListener('click', () => {
      // The button goes away, so the viewer puts focus on the stage once it is ready.
      figure.dataset.pbFocus = '';
      button.remove();
      start(figure);
    }, { once: true });
    figure.querySelector('.pb-scene-stage')?.append(button);
  }
}

boot();
