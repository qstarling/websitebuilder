/** The page canvas's frame, with snap guides and the selection's size drawn over it; its state is `canvas-state.ts`. */

import { For, Show } from 'solid-js';
import CANVAS_CSS from './canvas.css?raw';
import type { CanvasState } from './canvas-state';
import { animationPreviewCss } from './animation-preview';
import { PreviewFrame } from './PreviewFrame';
import { VectorOverlay } from './VectorOverlay';
import type { VectorEditor } from './vector-state';

export type PreviewWidth = 'desktop' | 'tablet' | 'mobile';

/** A number for display: whole pixels unless there is a fraction worth showing. */
const px = (value: number) => String(Math.round(value * 10) / 10);

export function CanvasView(props: { canvas: CanvasState; vector: VectorEditor; previewWidth: PreviewWidth; hasPage: boolean }) {
  const canvas = props.canvas;
  return (
    <article
      class="page-preview"
      classList={{ tablet: props.previewWidth === 'tablet', mobile: props.previewWidth === 'mobile' }}
      ref={canvas.setPreviewElement}
    >
      <PreviewFrame
        title="Page canvas"
        html={canvas.rendered().html}
        css={canvas.rendered().css}
        frameCss={CANVAS_CSS}
        extraCss={canvas.selectionCss() + animationPreviewCss()}
        hidden={!props.hasPage}
        onDocument={canvas.setCanvasDoc}
      >
        {/* Guides, the badge and the vector overlay are in page coordinates: drawn from the page's corner, below the site header. */}
        <div class="page-overlay" style={{ left: `${canvas.pageOffset().x}px`, top: `${canvas.pageOffset().y}px` }}>
          <div class="layout-overlay" aria-hidden="true">
            <For each={canvas.guides()}>
              {(guide) => (
                <div
                  class={`snap-guide ${guide.axis}`}
                  style={guide.axis === 'x'
                    ? { left: `${guide.at}px`, top: `${guide.from}px`, height: `${guide.to - guide.from}px` }
                    : { top: `${guide.at}px`, left: `${guide.from}px`, width: `${guide.to - guide.from}px` }}
                />
              )}
            </For>
            <Show when={canvas.selectedBox()}>
              {(box) => (
                <div class="frame-badge" style={{ left: `${box().x}px`, top: `${box().y + box().height + 6}px` }}>
                  {px(box().width)} × {px(box().height)}
                </div>
              )}
            </Show>
          </div>
          {/* Not under the aria-hidden layer: its anchors and handles are controls. */}
          <VectorOverlay vector={props.vector} box={canvas.selectedBox()} />
        </div>
      </PreviewFrame>
      <Show when={!props.hasPage}>
        <div class="empty-copy">Create a page to begin.</div>
      </Show>
    </article>
  );
}

const WIDTHS: { value: PreviewWidth; label: string }[] = [
  { value: 'desktop', label: 'Desktop' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'mobile', label: 'Mobile' },
];

/** The Desktop, Tablet and Mobile buttons above the canvas and the post preview. */
export function ViewportControls(props: { width: PreviewWidth; onChange(width: PreviewWidth): void }) {
  return (
    <div class="viewport-controls" aria-label="Preview width">
      <For each={WIDTHS}>
        {(width) => <button classList={{ active: props.width === width.value }} onClick={() => props.onChange(width.value)}>{width.label}</button>}
      </For>
    </div>
  );
}
