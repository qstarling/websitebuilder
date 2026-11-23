/**
 * Assets: the images and models that published pages reference by a local (relative) URL are copied into the
 * site under `assets/`, and the pages are pointed at the copies. Remote `http(s)` URLs are left as links.
 *
 * Publishing stays pure: `publishSite` only decides which assets are needed and where they go. Reading their
 * bytes is the job of an {@link AssetLoader}, supplied by the host (the file system in the CLI, `fetch` in the
 * editor), and {@link bundleAssets} adds them to the site.
 */

import type { PublishIssue, PublishResult, PublishedAsset, PublishedFile } from './types.js';

/** Folder of the site that holds copied assets. Pages may not use it as their first route segment. */
export const ASSETS_DIR = 'assets';

/** Reads one asset's bytes. Throws (or rejects) when it cannot, with a message that says why. */
export type AssetLoader = (asset: PublishedAsset) => Promise<Uint8Array>;

const CONTENT_TYPES: Record<string, string> = {
  avif: 'image/avif',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  obj: 'model/obj',
  stl: 'model/stl',
  usdz: 'model/vnd.usdz+zip',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  otf: 'font/otf',
  ttf: 'font/ttf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

const MAX_NAME_LENGTH = 100;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** True for a URL that names a file next to the document: no scheme, not protocol-relative, not just a fragment. */
export function isLocalAssetUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('?')) return false;
  if (/^[\\/]{2}/.test(trimmed)) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

/**
 * The asset a local URL points at, as a path relative to the asset folder: query and fragment dropped,
 * percent-escapes decoded, leading `/` and `./` removed. `img/a.png`, `./img/a.png` and `/img/a.png?v=2` are
 * all `img/a.png`. Returns null when nothing names a file (e.g. `./` or `img/`).
 */
export function assetKey(url: string): string | null {
  let path = url.trim().replace(/[?#].*$/s, '').replace(/\\/g, '/');
  try {
    path = decodeURIComponent(path);
  } catch {
    // A stray "%" is kept as written.
  }
  const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || path.endsWith('/')) return null;
  return segments.join('/');
}

/** A file name that is safe on every file system and in a URL without escaping. */
function safeFileName(key: string): string {
  const base = key.slice(key.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const clean = (text: string) => text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  let stem = clean(dot > 0 ? base.slice(0, dot) : base) || 'asset';
  const ext = dot > 0 ? clean(base.slice(dot + 1)).toLowerCase() : '';
  if (WINDOWS_RESERVED.test(stem)) stem = `${stem}-file`;
  stem = stem.slice(0, MAX_NAME_LENGTH - ext.length - 1);
  return ext ? `${stem}.${ext}` : stem;
}

export function contentTypeOf(path: string): string {
  const dot = path.lastIndexOf('.');
  return (dot >= 0 && CONTENT_TYPES[path.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

/**
 * Decides where each referenced asset goes in the site. The first asset to want a name gets it; a different
 * asset with the same file name gets `-2`, `-3`, ... Pages and their nodes are visited in a fixed order, so
 * the same document always gives the same names.
 */
export class AssetPlan {
  private readonly byKey = new Map<string, PublishedAsset>();
  private readonly taken = new Set<string>();

  /** Output path (`assets/name.ext`) for a local URL, or null for a remote URL or one that names no file. */
  claim(url: string): string | null {
    if (!isLocalAssetUrl(url)) return null;
    const key = assetKey(url);
    if (key === null) return null;
    const existing = this.byKey.get(key);
    if (existing) return existing.path;

    const name = safeFileName(key);
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let path = `${ASSETS_DIR}/${name}`;
    for (let n = 2; this.taken.has(path.toLowerCase()); n += 1) path = `${ASSETS_DIR}/${stem}-${n}${ext}`;
    this.taken.add(path.toLowerCase());
    const asset: PublishedAsset = { source: key, path, contentType: contentTypeOf(path) };
    this.byKey.set(key, asset);
    return path;
  }

  list(): PublishedAsset[] {
    return [...this.byKey.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
}

/** How a page at `pagePath` refers to a site file at `target`: relative, so the site also works from a sub-folder. */
export function relativeHref(pagePath: string, target: string): string {
  const depth = pagePath.split('/').length - 1;
  return `${'../'.repeat(depth)}${target}`;
}

/**
 * Loads every asset the result needs and adds it to `files`. All-or-nothing like publishing itself: if any asset
 * cannot be loaded, the result is not `ok`, its `files` are empty, and each failure is a `missing-asset` error.
 */
export async function bundleAssets(result: PublishResult, load: AssetLoader): Promise<PublishResult> {
  if (!result.ok || result.assets.length === 0) return result;

  const errors: PublishIssue[] = [];
  const loaded = await Promise.all(
    result.assets.map(async (asset): Promise<PublishedFile | null> => {
      try {
        const content = await load(asset);
        return { path: asset.path, content, contentType: asset.contentType };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        errors.push({ code: 'missing-asset', message: `Asset "${asset.source}" could not be copied: ${reason}` });
        return null;
      }
    }),
  );
  if (errors.length > 0) {
    errors.sort((a, b) => (a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
    return { ...result, ok: false, files: [], errors: [...result.errors, ...errors] };
  }
  const files = [...result.files, ...loaded.filter((file): file is PublishedFile => file !== null)];
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ...result, files };
}

/** The part of `fetch` the loader uses, so this package needs no DOM types. */
export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/**
 * A loader for browsers (and anything else with `fetch`): each asset is fetched from `prefix` + its source,
 * with each path segment URL-encoded. With the default prefix `''`, a browser resolves it against the page, so
 * in the editor `img/a.png` comes from the editor's own `img/a.png` (Vite serves it from `public/`).
 */
export function fetchAssetLoader(fetchFn: FetchLike, prefix = ''): AssetLoader {
  return async (asset) => {
    const url = `${prefix}${asset.source.split('/').map(encodeURIComponent).join('/')}`;
    const response = await fetchFn(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
}
