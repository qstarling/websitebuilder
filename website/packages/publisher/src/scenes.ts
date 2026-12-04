/**
 * What publishing needs to know about 3D scenes: the assets a `model3d` node uses, a model's bundled file, and the
 * scene runtime's files (`PublishOptions.sceneRuntime`, from `@portfolio-blog/scene-runtime/files`).
 */
import { MODEL_FILE_PATTERN } from '@portfolio-blog/renderer';
import type { AssetRef, SiteDocument } from '@portfolio-blog/schema-ts';
import type { PublishedAsset, PublishedFile } from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const SHA256 = /^[0-9a-f]{64}$/;
/** A runtime file: `assets/scene-<part>.<12 hex>.<js|wasm>`, named by its content like the asset pipeline's files. */
const RUNTIME_FILE = /^assets\/scene-[a-z]+\.[0-9a-f]{12}\.(?:js|wasm)$/;

/**
 * Whether the document has a 3D element showing a scene with a model, so publishing needs the scene runtime. The CLI
 * and the editor ask this before importing `@portfolio-blog/scene-runtime/files`, which is large.
 */
export function needsSceneRuntime(doc: SiteDocument): boolean {
  const scenes = isRecord(doc.scenes) ? doc.scenes : {};
  return Object.values(isRecord(doc.nodes) ? doc.nodes : {}).some((node) => {
    if (!isRecord(node) || node.type !== 'model3d' || !isRecord(node.properties)) return false;
    const sceneId = node.properties.sceneId;
    const scene: unknown = typeof sceneId === 'string' && Object.hasOwn(scenes, sceneId) ? scenes[sceneId] : undefined;
    return isRecord(scene) && typeof scene.modelAssetId === 'string';
  });
}

/** The ids of the assets a `model3d` node shows: its scene's model and poster. */
export function sceneAssetIds(doc: SiteDocument, node: Record<string, unknown>): string[] {
  const props = isRecord(node.properties) ? node.properties : {};
  const sceneId = props.sceneId;
  if (node.type !== 'model3d' || typeof sceneId !== 'string' || !isRecord(doc.scenes) || !Object.hasOwn(doc.scenes, sceneId)) return [];
  // Not validated: an imported document can hold anything under a scene's key.
  const scene: unknown = doc.scenes[sceneId];
  if (!isRecord(scene)) return [];
  return [scene.modelAssetId, scene.posterAssetId].filter((id): id is string => typeof id === 'string');
}

/** A model's GLB as a file to bundle, or `undefined` when the asset has no processed file (only a URL). */
export function modelFile(asset: AssetRef): PublishedAsset | undefined {
  const file = asset.model?.file;
  if (asset.type !== 'model' || typeof file !== 'string' || !MODEL_FILE_PATTERN.test(file)) return undefined;
  const sha256 = asset.model?.sha256;
  return {
    path: `assets/${file}`,
    file,
    url: asset.url,
    ...(typeof sha256 === 'string' && SHA256.test(sha256) && sha256.startsWith(file.slice(-16, -4)) ? { sha256 } : {}),
    mimeType: 'model/gltf-binary',
    assetId: asset.id,
  };
}

/** The scene runtime's files and the two the pages link: the boot script and the Wasm. */
export interface SceneRuntime {
  files: PublishedFile[];
  boot: string;
  wasm: string;
}

/** Checks the runtime files the caller passed: hashed names under `assets/`, with one boot script and one Wasm module. */
export function readSceneRuntime(files: readonly PublishedFile[]): SceneRuntime | string {
  const bad = files.find((file) => !RUNTIME_FILE.test(file.path));
  if (bad) return `"${bad.path}" is not a scene runtime file (assets/scene-<name>.<12 hex>.js or .wasm).`;
  const boot = files.filter((file) => file.path.startsWith('assets/scene-boot.'));
  const wasm = files.filter((file) => file.path.endsWith('.wasm'));
  if (boot.length !== 1 || wasm.length !== 1) return 'The scene runtime must have one boot script and one Wasm module.';
  return { files: [...files], boot: boot[0]!.path, wasm: wasm[0]!.path };
}
