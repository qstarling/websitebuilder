/**
 * A sandboxed iframe that shows the renderer's output: the page canvas and the post preview.
 *
 * The renderer escapes everything it takes from a document, but the editor keeps the asset
 * server's upload token in localStorage, so its HTML is not put into the editor's own page. The
 * frame is sandboxed without `allow-scripts`: nothing in it can run, not even an inline event
 * handler, and it cannot submit forms, open popups or navigate the editor. `allow-same-origin`
 * lets the editor (not the frame) reach into it to measure elements, draw the selection and
 * handle presses, the way it did when the page was part of its own document.
 *
 * The frame is the preview's viewport, so the page's breakpoints are ordinary media queries, as
 * on the published site.
 */

import { Show, createEffect, createSignal, onCleanup, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';

/** No `allow-scripts`, ever: with it and `allow-same-origin`, the frame could remove its own sandbox. */
export const PREVIEW_SANDBOX = 'allow-same-origin';

/** The frame's document: a style for each layer, and a host for the page and the overlay drawn on it. */
const FRAME_DOCUMENT =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<style data-frame></style><style data-page></style><style data-extra></style>' +
  '</head><body><div class="page-content"><div class="page-html"></div></div></body></html>';

/** What every preview frame needs: no margin around the page, and a positioned box for overlays. */
const FRAME_CSS = `html, body { margin: 0; }
.page-content { position: relative; }`;

/**
 * Whether `target` is an element. Elements in the frame belong to its own window, so
 * `instanceof Element` (this window's Element) is false for them.
 */
export function isElement(target: EventTarget | null): target is Element {
  return target !== null && (target as Node).nodeType === 1;
}

export interface PreviewFrameProps {
  /** The frame's accessible name. */
  title: string;
  /** The rendered page: its HTML (escaped by the renderer) and stylesheet. */
  html: string;
  css: string;
  /** Editor-only rules on top of the page, such as hover outlines and the selection. */
  frameCss?: string;
  extraCss?: string;
  /** Hides the frame (while keeping it, and its document, alive). */
  hidden?: boolean;
  /** Called with the frame's document once it is ready, and with null when it goes away. */
  onDocument?(doc: Document | null): void;
  /** Drawn over the page inside the frame, positioned against the top-left corner of what it renders (with any site header). */
  children?: JSX.Element;
}

export function PreviewFrame(props: PreviewFrameProps) {
  const [frameDoc, setFrameDoc] = createSignal<Document | null>(null);
  let iframe: HTMLIFrameElement | undefined;

  function loaded() {
    const doc = iframe?.contentDocument ?? null;
    // The initial about:blank document fires no load; anything else without the host is not ours.
    if (!doc?.querySelector('.page-html')) return;
    setFrameDoc(doc);
    props.onDocument?.(doc);
  }
  onCleanup(() => props.onDocument?.(null));

  const fill = (selector: string, text: () => string) => createEffect(() => {
    const doc = frameDoc();
    const element = doc?.querySelector(selector);
    if (element) element.textContent = text();
  });
  fill('style[data-frame]', () => `${FRAME_CSS}\n${props.frameCss ?? ''}`);
  fill('style[data-page]', () => props.css);
  fill('style[data-extra]', () => props.extraCss ?? '');
  createEffect(() => {
    const host = frameDoc()?.querySelector('.page-html');
    // Parsed in a document where scripts cannot run, so even a renderer bug that let markup through stays inert.
    if (host) host.innerHTML = props.html;
  });

  return (
    <>
      <iframe
        ref={(el) => { iframe = el; }}
        class="preview-frame"
        classList={{ hidden: props.hidden === true }}
        title={props.title}
        sandbox={PREVIEW_SANDBOX}
        srcdoc={FRAME_DOCUMENT}
        onLoad={loaded}
      />
      <Show when={frameDoc()?.querySelector('.page-content')}>
        {(host) => <Portal mount={host()}>{props.children}</Portal>}
      </Show>
    </>
  );
}
