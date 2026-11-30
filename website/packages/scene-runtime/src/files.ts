/**
 * The files a published site with 3D scenes serves, for the publisher (`PublishOptions.sceneRuntime`). Each is named
 * by the first 12 hex digits of its SHA-256, so it can be cached forever and a new build gets new names.
 *
 * - `assets/scene-boot.<h>.js`: about 2 KB, loaded as a module by every page with a scene.
 * - `assets/scene-viewer.<h>.js`: three.js, its glTF loader and the viewer, imported by the boot script on demand.
 * - `assets/scene-interaction.<h>.wasm`: the camera and hotspot maths, fetched by the viewer.
 *
 * The contents are embedded (the Wasm as base64), so this module is large: import it only to publish a site that
 * has scenes.
 */
import { wasmBytes } from '@portfolio-blog/layout/bridge';
import { SCENE_BOOT, SCENE_VIEWER, SCENE_WASM } from './generated/runtime-files.js';

/** One runtime file: its path in the site, its content, and its type. */
export interface SceneRuntimeFile {
  path: string;
  content: string | Uint8Array;
  contentType: string;
}

export const SCENE_BOOT_PATH = SCENE_BOOT.path;
export const SCENE_VIEWER_PATH = SCENE_VIEWER.path;
export const SCENE_WASM_PATH = SCENE_WASM.path;

/** The boot script, the viewer and the Wasm module, in that order. */
export function sceneRuntimeFiles(): SceneRuntimeFile[] {
  return [
    { path: SCENE_BOOT.path, content: SCENE_BOOT.content, contentType: 'text/javascript; charset=utf-8' },
    { path: SCENE_VIEWER.path, content: SCENE_VIEWER.content, contentType: 'text/javascript; charset=utf-8' },
    { path: SCENE_WASM.path, content: wasmBytes(SCENE_WASM.base64), contentType: 'application/wasm' },
  ];
}
