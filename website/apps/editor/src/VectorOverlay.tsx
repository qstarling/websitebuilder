/**
 * What the vector editor draws over the vector being edited, inside the canvas frame: the selection with its
 * resize and rotate handles, the anchors and handles of the path being edited, the pen path, the marquee and the
 * snap guides. It is an SVG with the vector's own viewBox, laid exactly over it, so everything is in viewBox units
 * like the shapes. Its anchors and handles can be reached with Tab; the state is `vector-state.ts`.
 *
 * Listeners are attached with `on:`, not Solid's delegated handlers, which listen on the editor's document and so
 * never hear events from inside the frame.
 */

import { For, Show, createEffect, createMemo } from 'solid-js';
import type { Point } from '@portfolio-blog/layout';
import type { Rect } from './layout-editing';
import { viewBoxOf } from './vector-editing';
import type { VectorEditor } from './vector-state';
import { HANDLES, anchorLabel, handlePosition, selectionBounds, type AnchorPart, type AnchorRef, type OverlayTarget } from './vector-tools';

/** Handle sizes and distances, in screen px. */
const HANDLE_PX = 8;
const ANCHOR_PX = 7;
const ROTATE_OFFSET_PX = 22;

function targetOf(element: Element | null): OverlayTarget | null {
  const hit = element?.closest('[data-handle], [data-rotate], [data-anchor]');
  if (!hit) return null;
  const handle = hit.getAttribute('data-handle');
  if (handle) return { kind: 'handle', handle: handle as Extract<OverlayTarget, { kind: 'handle' }>['handle'] };
  if (hit.hasAttribute('data-rotate')) return { kind: 'rotate' };
  const [subpath, index, part] = (hit.getAttribute('data-anchor') ?? '').split(':');
  return { kind: 'anchor', ref: { subpath: Number(subpath), index: Number(index), part: part as AnchorPart } };
}

const refKey = (ref: AnchorRef) => `${ref.subpath}:${ref.index}:${ref.part}`;

export function VectorOverlay(props: { vector: VectorEditor; box: Rect | null }) {
  const vector = props.vector;
  let svg: SVGSVGElement | undefined;
  const viewBox = createMemo(() => viewBoxOf(vector.node()));
  /** Screen px per viewBox unit: the viewBox is fitted into the box whole (`xMidYMid meet`, SVG's default). */
  const scale = createMemo(() => {
    const box = props.box;
    const vb = viewBox();
    return box && vb.width > 0 && vb.height > 0 ? Math.min(box.width / vb.width, box.height / vb.height) : 1;
  });
  createEffect(() => vector.setScale(scale()));
  const px = (value: number) => value / scale();

  /** A pointer position in viewBox units, through the overlay's own transform. */
  function toViewBox(event: PointerEvent): Point {
    const matrix = svg?.getScreenCTM();
    if (!matrix) return { x: event.clientX, y: event.clientY };
    // An SVGMatrix, which has no transformPoint: applied by hand.
    const { a, b, c, d, e, f } = matrix.inverse();
    return { x: a * event.clientX + c * event.clientY + e, y: b * event.clientX + d * event.clientY + f };
  }

  function down(event: PointerEvent) {
    if (event.button !== 0) return;
    const target = targetOf(event.target as Element | null);
    if (vector.overlayDown(toViewBox(event), target, event)) {
      event.preventDefault();
      svg?.setPointerCapture(event.pointerId);
    }
  }

  const outlines = createMemo(() => {
    const geometry = vector.geometry();
    if (!geometry) return [];
    return vector.shapes().filter((shape) => vector.selection().includes(shape.id)).flatMap((shape) => {
      try {
        return [{ id: shape.id, d: geometry.shapeToPath(shape).d ?? '' }];
      } catch {
        return [];
      }
    });
  });
  const bounds = createMemo(() => {
    const geometry = vector.geometry();
    return geometry && vector.tool() === 'select' ? selectionBounds({ geometry, shapes: vector.shapes() }, vector.selection()) : null;
  });
  const anchors = createMemo(() => {
    const model = vector.directModel();
    if (!model || vector.tool() !== 'direct') return [];
    return model.subpaths.flatMap((sub, subpath) => sub.anchors.map((anchor, index) => ({ anchor, subpath, index, model })));
  });
  const penPath = createMemo(() => {
    const anchors = vector.pen();
    const geometry = vector.geometry();
    return anchors && anchors.length > 0 && geometry ? geometry.pathToD({ subpaths: [{ closed: false, anchors }] }) : '';
  });

  const focusPart = (ref: AnchorRef) => () => vector.setAnchor(ref);
  const isActive = (ref: AnchorRef) => {
    const current = vector.anchor();
    return current !== null && refKey(current) === refKey(ref);
  };

  return (
    <Show when={props.box && vector.editing() && vector.status() === 'ready'}>
      <svg
        ref={(element) => { svg = element; }}
        class="vector-overlay"
        role="group"
        aria-label={`Shapes of ${String(vector.node()?.properties?.label ?? 'the vector')}`}
        viewBox={`${viewBox().x} ${viewBox().y} ${viewBox().width} ${viewBox().height}`}
        style={{ left: `${props.box!.x}px`, top: `${props.box!.y}px`, width: `${props.box!.width}px`, height: `${props.box!.height}px` }}
        data-tool={vector.tool()}
        on:pointerdown={down}
        on:pointermove={(event: PointerEvent) => vector.overlayMove(toViewBox(event), event)}
        on:pointerup={(event: PointerEvent) => vector.overlayUp(toViewBox(event), event)}
        on:pointercancel={() => vector.cancel()}
        // The overlay captures the pointer on a press, which sends the click to it: look under the pointer instead.
        on:dblclick={(event: MouseEvent) => vector.overlayDoubleClick(targetOf(svg?.ownerDocument.elementFromPoint(event.clientX, event.clientY) ?? null))}
      >
        <rect class="vector-surface" x={viewBox().x} y={viewBox().y} width={viewBox().width} height={viewBox().height} />
        <For each={outlines()}>{(outline) => <path class="vector-outline" d={outline.d} />}</For>
        <Show when={bounds()}>
          {(box) => (
            <g class="vector-selection">
              <rect class="vector-bounds" x={box().x} y={box().y} width={box().width} height={box().height} />
              <line class="vector-rotate-stem" x1={box().x + box().width / 2} y1={box().y} x2={box().x + box().width / 2} y2={box().y - px(ROTATE_OFFSET_PX)} />
              <circle class="vector-rotate" data-rotate="" cx={box().x + box().width / 2} cy={box().y - px(ROTATE_OFFSET_PX)} r={px(HANDLE_PX / 2)}>
                <title>Rotate (Shift: 15° steps)</title>
              </circle>
              <For each={HANDLES}>
                {(handle) => {
                  const at = () => handlePosition(box(), handle);
                  return <rect class="vector-handle" data-handle={handle} x={at().x - px(HANDLE_PX / 2)} y={at().y - px(HANDLE_PX / 2)} width={px(HANDLE_PX)} height={px(HANDLE_PX)} />;
                }}
              </For>
            </g>
          )}
        </Show>
        <For each={anchors()}>
          {(item) => {
            const ref = { subpath: item.subpath, index: item.index, part: 'anchor' as const };
            const handles = () => (['in', 'out'] as const).filter((part) => item.anchor[part]);
            return (
              <g class="vector-anchor-group">
                <For each={handles()}>
                  {(part) => {
                    const handleRef = { ...ref, part };
                    const at = () => item.anchor[part]!;
                    return (
                      <>
                        <line class="vector-handle-line" x1={item.anchor.x} y1={item.anchor.y} x2={at().x} y2={at().y} />
                        <circle
                          class="vector-control"
                          classList={{ active: isActive(handleRef) }}
                          data-anchor={refKey(handleRef)}
                          tabindex="0"
                          role="button"
                          aria-label={anchorLabel(item.model, handleRef)}
                          cx={at().x}
                          cy={at().y}
                          r={px(ANCHOR_PX / 2)}
                          on:focus={focusPart(handleRef)}
                        />
                      </>
                    );
                  }}
                </For>
                <rect
                  class="vector-anchor"
                  classList={{ active: isActive(ref) }}
                  data-anchor={refKey(ref)}
                  tabindex="0"
                  role="button"
                  aria-label={anchorLabel(item.model, ref)}
                  x={item.anchor.x - px(ANCHOR_PX / 2)}
                  y={item.anchor.y - px(ANCHOR_PX / 2)}
                  width={px(ANCHOR_PX)}
                  height={px(ANCHOR_PX)}
                  on:focus={focusPart(ref)}
                />
              </g>
            );
          }}
        </For>
        <Show when={penPath()}>
          <path class="vector-pen" d={penPath()} />
          <For each={vector.pen() ?? []}>
            {(anchor, i) => <circle class="vector-pen-anchor" classList={{ first: i() === 0 }} cx={anchor.x} cy={anchor.y} r={px(i() === 0 ? ANCHOR_PX : ANCHOR_PX / 2)} />}
          </For>
        </Show>
        <Show when={vector.marquee()}>
          {(box) => <rect class="vector-marquee" x={box().x} y={box().y} width={box().width} height={box().height} />}
        </Show>
        <For each={vector.guides()}>
          {(guide) => guide.axis === 'x'
            ? <line class="vector-guide" x1={guide.at} x2={guide.at} y1={guide.from} y2={guide.to} />
            : <line class="vector-guide" y1={guide.at} y2={guide.at} x1={guide.from} x2={guide.to} />}
        </For>
      </svg>
    </Show>
  );
}
