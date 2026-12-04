/**
 * Talking to the asset pipeline (website/services/asset-pipeline): uploading an image or a 3D model and putting the
 * reference it returns into the document.
 */

import { getAsset, getScene, trimTrailingSlashes, type AssetRef, type SiteDocument } from '@portfolio-blog/document';

/** Where `pb-assets serve` listens by default. */
export const DEFAULT_ASSET_SERVER = 'http://127.0.0.1:8787';

/** Sent with every upload; `pb-assets serve` refuses uploads without it (see its README). */
export const UPLOAD_HEADER = 'X-PB-Upload';

/** The image types the pipeline accepts, for the file picker. */
export const ACCEPTED_IMAGE_TYPES = 'image/jpeg,image/png,image/gif,image/webp,image/avif';

/** The model files the pipeline accepts, for the file picker: browsers know few glTF types, so the extensions too. */
export const ACCEPTED_MODEL_TYPES = '.glb,.gltf,model/gltf-binary,model/gltf+json';

export interface AssetServerSettings {
  /** The server's address, e.g. `http://127.0.0.1:8787`. */
  url: string;
  /** The upload token, when the server was started with one. */
  token: string;
}

/** `https://host[:port][/path]` without a trailing slash, or null when it is not an http(s) address. */
export function normalizeServerUrl(value: string): string | null {
  const trimmed = trimTrailingSlashes(value.trim());
  if (!/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(trimmed)) return null;
  return trimmed;
}

export type UploadResult = { ok: true; asset: AssetRef } | { ok: false; message: string };

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether the server's answer looks like an AssetRef of `type`, so nothing odd lands in the document. */
function isAssetOfType(value: unknown, type: 'image' | 'model'): value is AssetRef {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '' || value.type !== type || typeof value.url !== 'string') return false;
  // A model is only usable once the pipeline has processed it: its file name, hash and bounds are what scenes need.
  return type === 'image' || (isRecord(value.model) && typeof value.model.file === 'string');
}

/**
 * What the pipeline's error codes mean for a model, put before the server's own message, which says exactly what it
 * found and what to do (which extension, which limit). The leads stay neutral, since one code covers several causes:
 * `unsupported-format` is also what a server that takes no models at all answers.
 */
const MODEL_ERRORS: Record<string, string> = {
  'corrupt-model': 'This model could not be read.',
  'model-too-complex': 'This model is too complex for the asset pipeline to optimise.',
  'unsupported-extension': 'This model uses a glTF extension the asset pipeline does not accept.',
  'unsupported-format': 'The asset server did not accept that file as a model.',
  'too-large': 'This model is too large for the asset server.',
};

/** A model that failed in the optimiser (a crash or a timeout): the server's own message is written for images. */
const MODEL_INTERNAL = 'The asset server could not optimise this model. Try again, or export it again from your 3D tool.';

/** The message for a refused upload: the server's own words, after what a model error code means. */
function refusal(status: number, body: unknown, type: 'image' | 'model'): string {
  if (status === 401) return 'The asset server needs its upload token. Add it under Asset server.';
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const message = typeof error.message === 'string' ? error.message : undefined;
  if (type === 'model' && (error.code === 'internal' || status >= 500)) return MODEL_INTERNAL;
  const meaning = type === 'model' && typeof error.code === 'string' ? MODEL_ERRORS[error.code] : undefined;
  if (meaning) return message ? `${meaning} ${message}` : meaning;
  return message ?? `The asset server answered ${status}.`;
}

/**
 * Uploads `file` to the asset pipeline and returns the asset it made, of `type`. Never throws: every failure comes
 * back as a message to show.
 */
async function uploadAsset(settings: AssetServerSettings, file: Blob, name: string, type: 'image' | 'model', fetcher: Fetcher): Promise<UploadResult> {
  const base = normalizeServerUrl(settings.url);
  if (base === null) return { ok: false, message: 'Set the asset server address first, e.g. http://127.0.0.1:8787.' };
  const form = new FormData();
  form.append('file', file, name);
  let response: Response;
  try {
    response = await fetcher(`${base}/v1/assets`, {
      method: 'POST',
      body: form,
      // The server refuses uploads without this header: a form on another website cannot send it.
      headers: { [UPLOAD_HEADER]: '1', ...(settings.token === '' ? {} : { Authorization: `Bearer ${settings.token}` }) },
    });
  } catch {
    return { ok: false, message: `Could not reach the asset server at ${base}. Is it running? Start it with "pb-assets serve".` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) return { ok: false, message: refusal(response.status, body, type) };
  if (!isAssetOfType(body, type)) {
    return { ok: false, message: `The asset server sent back something that is not ${type === 'image' ? 'an image' : 'a processed model'} asset.` };
  }
  return { ok: true, asset: body };
}

/**
 * Uploads `file` to the asset pipeline, which makes the responsive variants, and returns the asset to add to the
 * document. Never throws: every failure comes back as a message to show.
 */
export function uploadImage(settings: AssetServerSettings, file: Blob, name: string, fetcher: Fetcher = fetch): Promise<UploadResult> {
  return uploadAsset(settings, file, name, 'image', fetcher);
}

/** Uploads a glTF or GLB model, which the pipeline checks and optimises into one GLB. Never throws. */
export function uploadModel(settings: AssetServerSettings, file: Blob, name: string, fetcher: Fetcher = fetch): Promise<UploadResult> {
  return uploadAsset(settings, file, name, 'model', fetcher);
}

/** The document with `asset` added (or replaced, for the same id) and shown by image node `nodeId`. */
export function placeAsset(doc: SiteDocument, nodeId: string, asset: AssetRef): SiteDocument {
  const node = doc.nodes[nodeId];
  if (!node) return doc;
  const { src: _src, ...properties } = node.properties ?? {};
  return {
    ...doc,
    assets: { ...doc.assets, [asset.id]: asset },
    nodes: { ...doc.nodes, [nodeId]: { ...node, properties: { ...properties, assetId: asset.id } } },
  };
}

/** The document with image node `nodeId` showing nothing, and any asset no other node shows removed. */
export function clearImage(doc: SiteDocument, nodeId: string): SiteDocument {
  const node = doc.nodes[nodeId];
  if (!node) return doc;
  const { assetId, ...properties } = node.properties ?? {};
  const nodes = { ...doc.nodes, [nodeId]: { ...node, properties: { ...properties, src: '' } } };
  return { ...doc, nodes, assets: typeof assetId === 'string' ? pruneAssets(doc.assets, nodes, assetId) : doc.assets };
}

/** `assets` without `id`, unless a node in `nodes` still shows it. */
function pruneAssets(assets: SiteDocument['assets'], nodes: SiteDocument['nodes'], id: string): SiteDocument['assets'] {
  const stillUsed = Object.values(nodes).some((node) => node.properties?.assetId === id);
  if (stillUsed || !Object.hasOwn(assets, id)) return assets;
  const { [id]: _removed, ...rest } = assets;
  return rest;
}

/** The image assets in the document, newest upload last (insertion order), for picking one again. */
export function imageAssets(doc: SiteDocument): AssetRef[] {
  return Object.values(doc.assets).filter((asset) => asset.type === 'image');
}

/** A short description of an asset for the inspector, e.g. `hero.jpg · 3000×2000 · 18 files`. */
export function describeAsset(asset: AssetRef): string {
  const name = isRecord(asset.metadata) && typeof asset.metadata.originalName === 'string' ? asset.metadata.originalName : asset.id;
  const size = asset.width !== undefined && asset.height !== undefined ? ` · ${asset.width}×${asset.height}` : '';
  const files = asset.variants && asset.variants.length > 0 ? ` · ${asset.variants.length} files` : '';
  return `${name}${size}${files}`;
}

/** The smallest variant's URL, for a thumbnail, or the asset's own URL. */
export function thumbnailUrl(asset: AssetRef): string {
  const smallest = [...(asset.variants ?? [])].sort((a, b) => a.width - b.width)[0];
  return smallest?.url ?? asset.url;
}

/**
 * Whether publishing should offer to bundle images and models: some image node shows an asset that has variants, or
 * some 3D element shows a scene whose model the pipeline processed or whose poster has variants.
 */
export function hasBundlableAssets(doc: SiteDocument): boolean {
  const asset = (id: unknown) => (typeof id === 'string' ? getAsset(doc, id) : undefined);
  const hasVariants = (id: unknown) => (asset(id)?.variants?.length ?? 0) > 0;
  return Object.values(doc.nodes).some((node) => {
    if (node.type === 'image') return hasVariants(node.properties?.assetId);
    if (node.type !== 'model3d') return false;
    const sceneId = node.properties?.sceneId;
    const scene = typeof sceneId === 'string' ? getScene(doc, sceneId) : undefined;
    return scene !== undefined && (asset(scene.modelAssetId)?.model !== undefined || hasVariants(scene.posterAssetId));
  });
}
