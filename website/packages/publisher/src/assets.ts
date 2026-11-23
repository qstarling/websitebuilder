import type { PublishedAsset, SiteFile } from './types.js';

/** Why one asset file could not be bundled. */
export interface AssetFailure {
  asset: PublishedAsset;
  reason: string;
}

export interface LoadedAssets {
  /** The asset files that loaded and matched their content hash, ready to write or zip with the pages. */
  files: SiteFile[];
  failures: AssetFailure[];
}

/** The parts of Web Crypto and `fetch` used here. Both exist in browsers and in Node 18+; this package has no DOM types. */
interface Subtle {
  digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer>;
}
export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
/** The part of the WHATWG `URL` parser used here; it exists in browsers and in Node. */
type UrlParser = new (url: string) => { protocol: string; hostname: string };
const runtime = globalThis as { crypto?: { subtle?: Subtle }; fetch?: Fetcher; URL?: UrlParser };

/** Whether `url` is a well-formed absolute `http:` or `https:` address with a host. */
function isHttpUrl(url: string): boolean {
  if (!/^https?:\/\/[^/?#\s]/i.test(url)) return false;
  if (runtime.URL === undefined) return true;
  try {
    const parsed = new runtime.URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * Whether `bytes` are the file `asset` names, so a truncated download, a wrong file in the store, or a tampered
 * copy is caught before it is published. The whole SHA-256 is compared when the document has it; a document from
 * before the pipeline wrote it has only the first 12 hex digits, in the file's name. 12 digits catch accidents but
 * not a copy made to match them, which the full hash does.
 */
export async function assetMatches(asset: PublishedAsset, bytes: Uint8Array): Promise<boolean> {
  const named = /\.([0-9a-f]{12})\.[a-z]+$/.exec(asset.file)?.[1];
  if (named === undefined) return false;
  if (asset.sha256 !== undefined && !(/^[0-9a-f]{64}$/.test(asset.sha256) && asset.sha256.startsWith(named))) return false;
  const subtle = runtime.crypto?.subtle;
  if (subtle === undefined) throw new Error('Web Crypto is not available to check the file');
  const digest = toHex(await subtle.digest('SHA-256', bytes));
  return asset.sha256 !== undefined ? digest === asset.sha256 : digest.startsWith(named);
}

/**
 * Loads every asset file with `load` (from disk, or over the network), a few at a time, and checks each against
 * its content hash (see `assetMatches`). Failures are collected rather than thrown, so the caller can report them all at once.
 */
export async function loadAssets(
  assets: readonly PublishedAsset[],
  load: (asset: PublishedAsset) => Promise<Uint8Array>,
  concurrency = 6,
): Promise<LoadedAssets> {
  const files: (SiteFile | undefined)[] = new Array(assets.length);
  const failures: (AssetFailure | undefined)[] = new Array(assets.length);
  let next = 0;
  const worker = async () => {
    while (next < assets.length) {
      const index = next++;
      const asset = assets[index]!;
      try {
        const bytes = await load(asset);
        if (await assetMatches(asset, bytes)) files[index] = { path: asset.path, content: bytes };
        else failures[index] = { asset, reason: `its content does not match ${asset.sha256 !== undefined ? 'its SHA-256' : 'the hash in its name'}` };
      } catch (error) {
        failures[index] = { asset, reason: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, assets.length)) }, worker));
  return {
    files: files.filter((file): file is SiteFile => file !== undefined),
    failures: failures.filter((failure): failure is AssetFailure => failure !== undefined),
  };
}

/**
 * Loads an asset over HTTP(S) with `fetch`. The address comes from the document, which may have been imported,
 * so anything other than an `http:` or `https:` address (`file:`, `data:`, a relative path) is refused before any request is made.
 */
export async function fetchAsset(asset: PublishedAsset, fetcher: Fetcher | undefined = runtime.fetch): Promise<Uint8Array> {
  if (!isHttpUrl(asset.url)) throw new Error(`${JSON.stringify(asset.url)} is not an http(s) address`);
  if (fetcher === undefined) throw new Error('fetch is not available');
  const response = await fetcher(asset.url);
  if (!response.ok) throw new Error(`${asset.url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
