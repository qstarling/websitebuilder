/**
 * Responsive images from the asset pipeline. An asset the pipeline processed lists its variants: the same image
 * at several widths, in AVIF, WebP and a JPEG or PNG fallback. Here they become the sources of a `<picture>`.
 */

import type { AssetRef } from '@portfolio-blog/schema-ts';
import { sanitizeUrl, withBasePath } from './escape.js';

/** A variant file name as the asset pipeline writes it: `<name>-<width>w.<content hash>.<ext>`. */
export const ASSET_FILE_PATTERN = /^[a-z0-9][a-z0-9-]*-[0-9]+w\.[0-9a-f]{12}\.(?:avif|webp|jpg|png)$/;

/** Modern formats, best first: a browser takes the first `<source>` whose type it supports. */
const MODERN_TYPES = ['image/avif', 'image/webp'] as const;
const FALLBACK_TYPES = ['image/jpeg', 'image/png'] as const;

/** One variant, checked. */
export interface ImageVariant {
  url: string;
  /** The file's name in the pipeline's store, when it has a valid one. */
  file?: string;
  /**
   * The file's full SHA-256 (64 lowercase hex digits), when the variant has a well-formed one that agrees with the
   * hash in `file`. Documents from before the pipeline wrote it have none.
   */
  sha256?: string;
  mimeType: string;
  width: number;
  height: number;
}

/** What an image element needs: the fallback `<img>` and one `<source>` per modern format. */
export interface PictureSources {
  src: string;
  srcset?: string;
  width?: number;
  height?: number;
  sources: { type: string; srcset: string }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const isSize = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;

/** An asset's well-formed variants. Anything malformed is left out rather than rendered. */
export function imageVariants(asset: AssetRef): ImageVariant[] {
  if (!Array.isArray(asset.variants)) return [];
  const out: ImageVariant[] = [];
  for (const entry of asset.variants as unknown[]) {
    if (!isRecord(entry)) continue;
    const { url, file, mimeType, width, height, sha256 } = entry;
    if (typeof url !== 'string' || typeof mimeType !== 'string' || !isSize(width) || !isSize(height)) continue;
    const variant: ImageVariant = { url, mimeType, width, height };
    if (typeof file === 'string' && ASSET_FILE_PATTERN.test(file)) {
      variant.file = file;
      // A hash that contradicts the name vouches for nothing; the name's own 12 digits are then all there is.
      if (typeof sha256 === 'string' && SHA256_PATTERN.test(sha256) && file.includes(`w.${sha256.slice(0, 12)}.`)) variant.sha256 = sha256;
    }
    out.push(variant);
  }
  return out;
}

/**
 * Where a variant is linked from: `<assetPath>/<file>` when the files are bundled into the site, otherwise the URL
 * the pipeline gave it. `null` when that URL is unsafe, or would break a `srcset` (whitespace or a comma).
 */
function variantUrl(variant: ImageVariant, basePath: string, assetPath: string | undefined): string | null {
  if (assetPath !== undefined && variant.file !== undefined) return withBasePath(`${assetPath}/${variant.file}`, basePath);
  const url = sanitizeUrl(variant.url);
  if (url === null || /[\s,]/.test(url)) return null;
  return withBasePath(url, basePath);
}

/**
 * The `<picture>` sources for a processed image, or `undefined` when the asset has no usable variants (it is then
 * shown from its `url` alone, as before). The fallback `<img>` uses the JPEG or PNG variants; its `src` is the
 * widest one, and its `width` and `height` give the browser the aspect ratio before the file loads.
 */
export function pictureSources(asset: AssetRef, basePath: string, assetPath: string | undefined): PictureSources | undefined {
  const byType = new Map<string, { url: string; width: number; height: number }[]>();
  for (const variant of imageVariants(asset)) {
    const url = variantUrl(variant, basePath, assetPath);
    if (url === null) continue;
    const list = byType.get(variant.mimeType) ?? [];
    if (!list.some((entry) => entry.width === variant.width)) list.push({ url, width: variant.width, height: variant.height });
    byType.set(variant.mimeType, list);
  }
  if (byType.size === 0) return undefined;
  for (const list of byType.values()) list.sort((a, b) => a.width - b.width);
  const srcset = (list: { url: string; width: number }[]) => list.map((entry) => `${entry.url} ${entry.width}w`).join(', ');

  const sources = MODERN_TYPES.flatMap((type) => {
    const list = byType.get(type);
    return list ? [{ type, srcset: srcset(list) }] : [];
  });
  const preferred = FALLBACK_TYPES.find((type) => type === asset.mimeType && byType.has(type));
  const fallbackType = preferred ?? FALLBACK_TYPES.find((type) => byType.has(type));
  if (fallbackType !== undefined) {
    const list = byType.get(fallbackType)!;
    const widest = list[list.length - 1]!;
    return { src: widest.url, srcset: srcset(list), width: widest.width, height: widest.height, sources };
  }

  // Only modern formats: the <img> falls back to the asset's own URL, sized like the widest variant.
  const src = sanitizeUrl(asset.url);
  if (src === null || sources.length === 0) return undefined;
  const widest = [...byType.values()].flat().reduce((a, b) => (b.width > a.width ? b : a));
  return { src: withBasePath(src, basePath), width: widest.width, height: widest.height, sources };
}

/**
 * The variant files an asset needs on the site, for bundling: every well-formed variant with a valid file name.
 * The same file is listed once.
 */
export function assetFiles(asset: AssetRef): ImageVariant[] {
  const seen = new Set<string>();
  return imageVariants(asset).filter((variant) => {
    if (variant.file === undefined || seen.has(variant.file)) return false;
    seen.add(variant.file);
    return true;
  });
}
