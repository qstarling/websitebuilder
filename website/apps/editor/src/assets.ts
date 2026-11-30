/**
 * Talking to the asset pipeline (website/services/asset-pipeline): uploading an image or a 3D model and putting the
 * reference it returns into the document.
 */

import type { AssetRef, SiteDocument } from '@portfolio-blog/document';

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
  const trimmed = value.trim().replace(/\/+$/, '');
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
 * What the pipeline's model error codes mean for the person uploading, put before the server's own message, which
 * says exactly what it found. Other codes are explained well enough by the message alone.
 */
const MODEL_ERRORS: Record<string, string> = {
  'corrupt-model': 'This model could not be read: the file is damaged or is not valid glTF.',
  'model-too-complex': 'This model is too complex to optimise: reduce its triangles or texture sizes and try again.',
  'unsupported-extension': 'This model uses a glTF extension the pipeline does not accept: export it again without that compression.',
  'unsupported-format': 'That file is not a glTF model: upload a .glb, or a .gltf with its buffers and images embedded.',
  'too-large': 'That model file is too large for the asset server.',
};

/** The message for a refused upload: the server's own words, after what a model error code means. */
function refusal(status: number, body: unknown, type: 'image' | 'model'): string {
  if (status === 401) return 'The asset server needs its upload token. Add it under Asset server.';
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const message = typeof error.message === 'string' ? error.message : undefined;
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
  const own = (id: unknown) => (typeof id === 'string' && Object.hasOwn(doc.assets, id) ? doc.assets[id] : undefined);
  const hasVariants = (id: unknown) => (own(id)?.variants?.length ?? 0) > 0;
  return Object.values(doc.nodes).some((node) => {
    if (node.type === 'image') return hasVariants(node.properties?.assetId);
    if (node.type !== 'model3d') return false;
    const sceneId = node.properties?.sceneId;
    const scene = typeof sceneId === 'string' && Object.hasOwn(doc.scenes, sceneId) ? doc.scenes[sceneId] : undefined;
    return scene !== undefined && (own(scene.modelAssetId)?.model !== undefined || hasVariants(scene.posterAssetId));
  });
}
