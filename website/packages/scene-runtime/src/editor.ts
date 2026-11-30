/**
 * The editor's side of the scene runtime, imported on demand when a 3D element is selected: three.js with its glTF
 * loader, and the scene-interaction module embedded as base64, so it loads the same way in Vite, Node and tests.
 */
import { wasmBytes } from '@portfolio-blog/layout/bridge';
import { SCENE_WASM_BASE64 } from './generated/scene-interaction-wasm.js';
import { SceneInteraction } from './interaction.js';

export * as THREE from 'three';
export { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
export { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
export * from './interaction.js';
// The published viewer's lights, so the editor's 3D view is lit as the page will be.
export { sceneLights } from './viewer/lights.js';

let wasmModule: WebAssembly.Module | undefined;

const fresh = (): WebAssembly.Instance | undefined => wasmModule && new WebAssembly.Instance(wasmModule);

/** The scene interaction, compiled once per page. */
export async function loadEditorSceneInteraction(): Promise<SceneInteraction> {
  wasmModule ??= await WebAssembly.compile(wasmBytes(SCENE_WASM_BASE64));
  return new SceneInteraction(await WebAssembly.instantiate(wasmModule), fresh);
}

/** The scene interaction, synchronously: for Node and tests. */
export function loadEditorSceneInteractionSync(): SceneInteraction {
  wasmModule ??= new WebAssembly.Module(wasmBytes(SCENE_WASM_BASE64));
  return new SceneInteraction(new WebAssembly.Instance(wasmModule), fresh);
}
