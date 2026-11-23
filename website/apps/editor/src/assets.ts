/**
 * Talking to the asset pipeline (website/services/asset-pipeline): uploading an image and putting the reference
 * it returns into the document.
 */

import type { AssetRef, SiteDocument } from '@portfolio-blog/document';

/** Where `pb-assets serve` listens by default. */
export const DEFAULT_ASSET_SERVER = 'http://127.0.0.1:8787';

/** Sent with every upload; `pb-assets serve` refuses uploads without it (see its README). */
export const UPLOAD_HEADER = 'X-PB-Upload';

/** The image types the pipeline accepts, for the file picker. */
export const ACCEPTED_IMAGE_TYPES = 'image/jpeg,image/png,image/gif,image/webp,image/avif';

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

/** Whether the server's answer looks like an AssetRef for an image, so nothing odd lands in the document. */
function isImageAsset(value: unknown): value is AssetRef {
  return isRecord(value) && typeof value.id === 'string' && value.id !== '' && value.type === 'image' && typeof value.url === 'string';
}

/**
 * Uploads `file` to the asset pipeline, which makes the responsive variants, and returns the asset to add to the
 * document. Never throws: every failure comes back as a message to show.
 */
export async function uploadImage(settings: AssetServerSettings, file: Blob, name: string, fetcher: Fetcher = fetch): Promise<UploadResult> {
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
  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string' ? body.error.message : undefined;
    if (response.status === 401) return { ok: false, message: 'The asset server needs its upload token. Add it under Asset server.' };
    return { ok: false, message: error ?? `The asset server answered ${response.status}.` };
  }
  if (!isImageAsset(body)) return { ok: false, message: 'The asset server sent back something that is not an image asset.' };
  return { ok: true, asset: body };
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

/** Whether publishing should offer to bundle images: some image node shows an asset that has variants. */
export function hasBundlableImages(doc: SiteDocument): boolean {
  return Object.values(doc.nodes).some((node) => {
    const id = node.type === 'image' ? node.properties?.assetId : undefined;
    return typeof id === 'string' && Object.hasOwn(doc.assets, id) && (doc.assets[id]!.variants?.length ?? 0) > 0;
  });
}
