/**
 * The vector tools above the canvas. A click picks a tool for one shape, after which it goes back to Select; a
 * double-click keeps it. With a vector selected, it also steps in and out of editing its shapes.
 */

import { For, Show } from 'solid-js';
import type { VectorEditor } from './vector-state';
import { TOOLS } from './vector-tools';

export function VectorToolbar(props: { vector: VectorEditor }) {
  const vector = props.vector;
  return (
    <div class="vector-toolbar" role="toolbar" aria-label="Vector tools">
      <For each={TOOLS}>
        {(tool) => (
          <button
            classList={{ active: vector.tool() === tool.name, sticky: vector.tool() === tool.name && vector.sticky() }}
            aria-pressed={vector.tool() === tool.name}
            title={`${tool.label} (${tool.key})${tool.name === 'select' || tool.name === 'direct' ? '' : '; double-click to keep it'}`}
            onClick={() => vector.setTool(tool.name)}
            onDblClick={() => vector.setTool(tool.name, true)}
          >{tool.label}</button>
        )}
      </For>
      <Show when={vector.tool() === 'polygon'}>
        <label class="vector-sides">Sides
          <input type="number" min="3" max="24" value={vector.sides()} onChange={(event) => vector.setSides(Number(event.currentTarget.value))} />
        </label>
      </Show>
      <Show when={vector.node()}>
        <Show when={vector.editing()} fallback={<button class="vector-edit" title="Edit shapes (Enter)" onClick={() => vector.enter()}>Edit shapes</button>}>
          <button class="vector-edit" title="Finish editing (Escape)" onClick={() => vector.leave()}>Done</button>
        </Show>
      </Show>
    </div>
  );
}
