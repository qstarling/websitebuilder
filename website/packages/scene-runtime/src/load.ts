/**
 * Loading the scene-interaction module on a published page: a real `.wasm` file, compiled while it downloads and
 * once per page, however many scenes use it.
 */
import { SceneInteraction } from './interaction.js';

const modules = new Map<string, Promise<WebAssembly.Module>>();

async function compile(url: string): Promise<WebAssembly.Module> {
  try {
    return await WebAssembly.compileStreaming(fetch(url));
  } catch (error) {
    // A host that serves .wasm without `application/wasm` fails streaming with a TypeError: compile the bytes instead.
    // Anything else, such as a CSP refusing to compile Wasm at all, is final.
    if (!(error instanceof TypeError)) throw error;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return WebAssembly.compile(await response.arrayBuffer());
  }
}

/** The module at `url`, compiled the first time it is asked for; a failed load is tried again on the next call. */
export async function loadSceneInteraction(url: string): Promise<SceneInteraction> {
  let module = modules.get(url);
  if (!module) {
    module = compile(url);
    modules.set(url, module);
    module.catch(() => modules.delete(url));
  }
  const compiled = await module;
  return new SceneInteraction(await WebAssembly.instantiate(compiled), () => new WebAssembly.Instance(compiled));
}
