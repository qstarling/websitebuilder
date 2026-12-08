/**
 * The editor's side of the scene runtime, imported on demand when a 3D view opens: three.js with its glTF loader,
 * and the scene-interaction module. The module is a .wasm file of its own next to this one
 * (dist/generated/scene-interaction.wasm), which a bundler emits as an asset named by its hash and the browser
 * compiles while it downloads. `@portfolio-blog/scene-runtime/editor/node` loads the same file synchronously, for
 * Node and tests.
 */
import { SceneInteraction } from './interaction.js';

export * as THREE from 'three';
export { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
export { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
export * from './interaction.js';
// The published viewer's lights, so the editor's 3D view is lit as the page will be.
export { sceneLights } from './viewer/lights.js';

/** The module's address: a literal `new URL(…, import.meta.url)`, which Vite and other bundlers rewrite to the asset. */
const WASM_URL = new URL('./generated/scene-interaction.wasm', import.meta.url);

let compiling: Promise<WebAssembly.Module> | undefined;

async function compile(): Promise<WebAssembly.Module> {
  const response = await fetch(WASM_URL);
  if (!response.ok) throw new Error(`The scene module could not be loaded: ${response.status} for ${WASM_URL.href}.`);
  // Streaming compilation needs the server to send application/wasm; any other type is compiled from the bytes.
  if (response.headers.get('content-type')?.split(';')[0]?.trim() === 'application/wasm') return WebAssembly.compileStreaming(response);
  return WebAssembly.compile(await response.arrayBuffer());
}

/** The scene interaction, its module fetched and compiled once per page. */
export async function loadEditorSceneInteraction(): Promise<SceneInteraction> {
  // A failed fetch is tried again on the next call.
  compiling ??= compile().catch((error: unknown) => {
    compiling = undefined;
    throw error;
  });
  const wasmModule = await compiling;
  return new SceneInteraction(await WebAssembly.instantiate(wasmModule), () => new WebAssembly.Instance(wasmModule));
}
