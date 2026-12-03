/**
 * The scene interaction for Node and tests: the editor entry's module file (dist/generated/scene-interaction.wasm),
 * read and compiled synchronously. Browsers use `loadEditorSceneInteraction` from `@portfolio-blog/scene-runtime/editor`.
 */
/// <reference types="node" />
// Node only, so it may use Node's modules, unlike the rest of what this package ships.
import { readFileSync } from 'node:fs';
import { SceneInteraction } from './interaction.js';

let wasmModule: WebAssembly.Module | undefined;

/** The scene interaction, synchronously, its module compiled once per process. */
export function loadEditorSceneInteractionSync(): SceneInteraction {
  const compiled = (wasmModule ??= new WebAssembly.Module(readFileSync(new URL('./generated/scene-interaction.wasm', import.meta.url))));
  return new SceneInteraction(new WebAssembly.Instance(compiled), () => new WebAssembly.Instance(compiled));
}
