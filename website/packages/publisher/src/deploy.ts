/**
 * Deploying a published site to a host (`pb-host`, in `apps/host`): the client the CLI and the editor share.
 *
 * A deploy sends the list of the site's files with their SHA-256 hashes, uploads only the files the host does not
 * have yet (so an unchanged image is never sent twice), and finishes. Every deploy gets a preview address of its own;
 * a deploy made for production also goes live, and any finished deploy can be made live later (promoting a preview,
 * or rolling back).
 *
 * Like the rest of this package it uses only `fetch` and Web Crypto, so it runs in browsers and in Node.
 */

import { trimTrailingSlashes } from '@portfolio-blog/renderer';
import type { SiteFile } from './types.js';

/** Sent with every request that changes something; the host refuses such requests without it. */
export const DEPLOY_HEADER = 'X-PB-Deploy';

/** Where `pb-host serve` takes deploys by default. */
export const DEFAULT_HOST_URL = 'http://localhost:8790';

/** The host's deploy API, and its token when it was started with one. */
export interface HostTarget {
  /** The API's address, e.g. `http://localhost:8790` or `https://deploy.example.com`. */
  url: string;
  token?: string;
}

export interface DeployInfo {
  id: string;
  site: string;
  status: 'pending' | 'ready';
  createdAt: string;
  finishedAt?: string;
  fileCount: number;
  bytes: number;
  /** Where this deploy can be seen, whether or not it is live. */
  previewUrl: string;
  /** Whether this deploy is the one served at the site's own address. */
  production: boolean;
}

export interface SiteInfo {
  site: string;
  /** The site's own address, where the production deploy is served. */
  productionUrl: string;
  production: DeployInfo | null;
}

/** The parts of a `fetch` response used here. */
interface HttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}
export type DeployFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | Uint8Array },
) => Promise<HttpResponse>;

interface Subtle {
  digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer>;
}
const runtime = globalThis as { crypto?: { subtle?: Subtle }; fetch?: DeployFetcher; TextEncoder?: new () => { encode(text: string): Uint8Array } };

/** A deploy failure, with a message written to be shown as it is. */
export class DeployError extends Error {
  constructor(
    message: string,
    /** The host's HTTP status, when it answered. */
    readonly status?: number,
    /** The host's error code, e.g. `unauthorized` or `bad-path`. */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DeployError';
  }
}

/**
 * Site names, as the host accepts them: 1 to 49 lowercase letters, digits and single hyphens, starting and ending
 * with a letter or digit, so `<deploy id>--<site>` still fits in one DNS label. (The host checks this too.)
 */
export const isSiteName = (value: string): boolean => /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,47}[a-z0-9]$|^[a-z0-9]$/.test(value);

/** A valid site name made from any text (a project's name), or `site` when nothing usable is left. */
export function toSiteName(text: string): string {
  const name = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    // Runs of dashes are already one dash here, so one at each end is all there can be.
    .replace(/^-|-$/g, '')
    .slice(0, 49)
    .replace(/-$/, '');
  return name === '' ? 'site' : name;
}

/** `scheme://host[:port][/path]` without a trailing slash, or null when it is not an http(s) address. */
export function normalizeHostUrl(value: string): string | null {
  const trimmed = trimTrailingSlashes(value.trim());
  if (!/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(trimmed)) return null;
  return trimmed;
}

const toHex = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

function toBytes(content: string | Uint8Array): Uint8Array {
  if (typeof content !== 'string') return content;
  if (runtime.TextEncoder === undefined) throw new DeployError('TextEncoder is not available');
  return new runtime.TextEncoder().encode(content);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Talks to one host: adds the token and the deploy header, and turns every failure into a `DeployError`. */
function client(target: HostTarget, fetcher: DeployFetcher | undefined) {
  const base = normalizeHostUrl(target.url);
  if (base === null) throw new DeployError(`${JSON.stringify(target.url)} is not an http(s) address of a host.`);
  const doFetch = fetcher ?? runtime.fetch;
  if (doFetch === undefined) throw new DeployError('fetch is not available');
  return async function call(method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (target.token !== undefined && target.token !== '') headers.Authorization = `Bearer ${target.token}`;
    if (method !== 'GET') headers[DEPLOY_HEADER] = '1';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (raw !== undefined) headers['Content-Type'] = 'application/octet-stream';
    let response: HttpResponse;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : raw !== undefined ? { body: raw } : {}),
      });
    } catch {
      throw new DeployError(`Could not reach the host at ${base}. Is it running? Start it with "pb-host serve".`);
    }
    const text = await response.text().catch(() => '');
    let data: unknown;
    try {
      data = text === '' ? undefined : JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const error = isRecord(data) && isRecord(data.error) ? data.error : {};
      const code = typeof error.code === 'string' ? error.code : undefined;
      if (response.status === 401) throw new DeployError(`The host at ${base} needs its deploy token (PB_HOST_TOKEN), or the token is wrong.`, 401, code);
      const message = typeof error.message === 'string' ? error.message : `The host answered ${response.status}.`;
      throw new DeployError(message, response.status, code);
    }
    return data;
  };
}

function asDeploy(value: unknown): DeployInfo {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.previewUrl !== 'string') {
    throw new DeployError('The host sent back something that is not a deploy.');
  }
  return value as unknown as DeployInfo;
}

function asSite(value: unknown): SiteInfo {
  if (!isRecord(value) || typeof value.site !== 'string' || typeof value.productionUrl !== 'string') {
    throw new DeployError('The host sent back something that is not a site.');
  }
  return { site: value.site, productionUrl: value.productionUrl, production: value.production === null || value.production === undefined ? null : asDeploy(value.production) };
}

function checkSite(site: string): void {
  if (!isSiteName(site)) {
    throw new DeployError(`${JSON.stringify(site)} is not a valid site name: use 1 to 49 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.`);
  }
}

/** The site's addresses and its production deploy. Works before the first deploy too. */
export async function getSiteInfo(target: HostTarget, site: string, fetcher?: DeployFetcher): Promise<SiteInfo> {
  checkSite(site);
  return asSite(await client(target, fetcher)('GET', `/v1/sites/${site}`));
}

/** The site's deploys, newest first. */
export async function listDeploys(target: HostTarget, site: string, fetcher?: DeployFetcher): Promise<DeployInfo[]> {
  checkSite(site);
  const data = await client(target, fetcher)('GET', `/v1/sites/${site}/deploys`);
  if (!isRecord(data) || !Array.isArray(data.deploys)) throw new DeployError('The host sent back something that is not a list of deploys.');
  return data.deploys.map(asDeploy);
}

/** Makes a finished deploy live: promotes a preview, or rolls back to an earlier deploy. */
export async function setProduction(target: HostTarget, site: string, deployId: string, fetcher?: DeployFetcher): Promise<SiteInfo> {
  checkSite(site);
  return asSite(await client(target, fetcher)('POST', `/v1/sites/${site}/production`, { deploy: deployId }));
}

export interface DeployOptions {
  site: string;
  /** Make the deploy live once it is finished. Otherwise it is only a preview. */
  production?: boolean;
  fetcher?: DeployFetcher;
  /** Called after each uploaded file, with how many of the missing files are done. */
  onProgress?(uploaded: number, total: number): void;
  /** Files uploaded at once. */
  concurrency?: number;
}

/** Deploys the files of a published site (pages and bundled images, as for `createZip`) and returns the finished deploy. */
export async function deploySite(target: HostTarget, files: readonly SiteFile[], options: DeployOptions): Promise<DeployInfo> {
  checkSite(options.site);
  const call = client(target, options.fetcher);
  const subtle = runtime.crypto?.subtle;
  if (subtle === undefined) throw new DeployError('Web Crypto is not available to hash the files');
  const prepared = await Promise.all(
    files.map(async (file) => {
      const bytes = toBytes(file.content);
      return { path: file.path, bytes, sha256: toHex(await subtle.digest('SHA-256', bytes)) };
    }),
  );
  const site = options.site;
  const started = await call('POST', `/v1/sites/${site}/deploys`, {
    files: prepared.map(({ path, sha256, bytes }) => ({ path, sha256, size: bytes.byteLength })),
    production: options.production === true,
  });
  if (!isRecord(started) || !Array.isArray(started.missing)) throw new DeployError('The host sent back something that is not a started deploy.');
  const deploy = asDeploy(started.deploy);
  const byHash = new Map(prepared.map((file) => [file.sha256, file.bytes]));
  const missing = started.missing.filter((hash): hash is string => typeof hash === 'string' && byHash.has(hash));
  if (missing.length !== started.missing.length) throw new DeployError('The host asked for a file that is not part of this site.');

  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < missing.length) {
      const hash = missing[next++]!;
      await call('PUT', `/v1/sites/${site}/deploys/${deploy.id}/files/${hash}`, undefined, byHash.get(hash)!);
      done += 1;
      options.onProgress?.(done, missing.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, missing.length)) }, worker));

  const finished = await call('POST', `/v1/sites/${site}/deploys/${deploy.id}/finish`, {});
  if (!isRecord(finished)) throw new DeployError('The host sent back something that is not a deploy.');
  return asDeploy(finished.deploy);
}
