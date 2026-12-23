/**
 * Where the host keeps deployed sites, on disk under one root folder:
 *
 *     blobs/<first 2 hex>/<sha256>          every file of every deploy, once, named by its content hash
 *     sites/<site>/deploys/<deploy id>.json what one deploy is: its files (path -> hash and size) and its state
 *     sites/<site>/site.json                which deploy is live (production), and the history of that
 *     gc-hold.json                          pb-api's hold on deploy finishes, while it lasts: its id and end
 *
 * A deploy is immutable once finished, so its preview URL always shows the same site. Production is a pointer to a
 * deploy, so promoting a preview and rolling back are the same small write. Every JSON file is written to a temporary
 * name and renamed into place, so a crash never leaves a half-written record, and only validated site names, deploy
 * ids and hashes are ever joined onto the root: a site file's path is a key in a manifest, never a path on disk.
 *
 * One process owns a root. Changes to records are serialised within that process; two processes on one root are
 * not supported.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { contentTypeFor } from './content-types.js';
import { MAX_HEADERS_BYTES, readHeadersFile, type PageHeaders } from './headers.js';
import { isDeployId, isSha256, isSiteName, sitePathProblem } from './names.js';

/** A failure to report to the client, with the HTTP status and error code it is sent with. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export interface DeployFile {
  sha256: string;
  size: number;
}

export type DeployStatus = 'pending' | 'ready';

export interface DeployRecord {
  id: string;
  site: string;
  /** `pending` until every file has arrived and the deploy is finished; only `ready` deploys are served. */
  status: DeployStatus;
  createdAt: string;
  finishedAt?: string;
  /** Whether the deploy goes live (becomes production) when it is finished. */
  production: boolean;
  fileCount: number;
  bytes: number;
  files: Record<string, DeployFile>;
  /** Pages' own headers from the deploy's `_headers` file, by file path; set when the deploy is finished. */
  headers?: Record<string, PageHeaders>;
  /** What the host ignored in `_headers`. */
  warnings?: string[];
  /** The asset pipeline's file names the deploy's text files mention (see linkedFiles); set when it is finished. */
  linkedFiles?: string[];
  /** Who made it: its deploy token's `sub`. None for the legacy token, an open host, or a deploy made before this was recorded. */
  deployer?: string;
  /** When the deployer's deploy token was issued (its `iat`): pb-api gives no say over a site to a token older than it. */
  deployerTokenIssuedAt?: string;
}

export interface SiteRecord {
  site: string;
  /** The deploy served at the site's own address, or null before anything was made live. */
  production: string | null;
  /** The most recent changes of production, newest first, so a rollback can find the previous deploy. */
  history: { deploy: string; at: string }[];
}

export interface StoreLimits {
  /** Most files in one deploy. */
  maxFiles: number;
  /** Largest single file, in bytes. */
  maxFileBytes: number;
  /** Largest deploy, all files together, in bytes. */
  maxDeployBytes: number;
  /** Finished deploys kept per site, besides production. Older ones are deleted, newest kept. */
  keepDeploys: number;
  /** How long an unfinished deploy is kept, and how old an unreferenced file must be before it is deleted. */
  pendingTtlMs: number;
  /** The longest pb-api's hold on finishing deploys lasts, unless it releases it sooner (holdLinkedFiles). */
  holdMs: number;
  /** How long a deploy finish waits for a hold to end before it is refused, to try again. */
  holdWaitMs: number;
}

export const DEFAULT_LIMITS: StoreLimits = {
  maxFiles: 20_000,
  maxFileBytes: 100 << 20,
  maxDeployBytes: 1 << 30,
  keepDeploys: 20,
  pendingTtlMs: 60 * 60 * 1000,
  holdMs: 5 * 60 * 1000,
  holdWaitMs: 2 * 60 * 1000,
};

const HISTORY_LENGTH = 50;

/** 12 characters of lowercase base32 (60 random bits): a deploy id. */
function newDeployId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = randomBytes(12);
  let id = '';
  for (const byte of bytes) id += alphabet[byte & 31];
  return id;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads a JSON file, or returns undefined when it does not exist. */
async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Writes `value` as JSON to a temporary file next to `path` and renames it into place. */
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * The file of a deploy a URL path names, given as its decoded segments: the file itself, or the folder's
 * `index.html`. With a trailing slash only the folder's `index.html`.
 */
export function resolveFile(files: Record<string, DeployFile>, segments: string[], trailingSlash: boolean): string | undefined {
  const has = (path: string) => Object.hasOwn(files, path);
  const joined = segments.join('/');
  if (segments.length === 0) return has('index.html') ? 'index.html' : undefined;
  if (!trailingSlash && has(joined)) return joined;
  return has(`${joined}/index.html`) ? `${joined}/index.html` : undefined;
}

/** The segments of a URL path, decoded, or undefined when one does not decode. */
export function pathSegments(path: string): string[] | undefined {
  try {
    return path.split('/').filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/** The files kept deploys link: all of them, and each site's. */
export interface LinkedFiles {
  files: string[];
  sites: Record<string, SiteLinks>;
}

/**
 * The files a site's kept deploys link (`files`), the users who made those that link any (`deployers`, deploy tokens'
 * `sub`: a deploy that links nothing gives its maker no say), and those of the deploys that have no deployer
 * (`unscoped`: made with the legacy token, on an open host, or before the host recorded one), which count for
 * everyone's assets. `byDeployer` has each deployer's kept deploys that link any, oldest first, each with when it was
 * made (`at`), when its deploy token was issued (`issuedAt`, when recorded) and the files it links that none of theirs
 * before it does: a site name deleted and taken again keeps its deploys, and a former deployer's token for the name
 * may still be valid, so pb-api counts the files of those made, or whose token was issued, before the site it knows
 * for everyone's.
 */
export interface SiteLinks {
  files: string[];
  deployers: string[];
  unscoped: string[];
  byDeployer: Record<string, { at: string; issuedAt?: string; files: string[] }[]>;
}

/**
 * The asset pipeline's file names, as pb-assets' FilePattern and ModelFilePattern (internal/pipeline/pipeline.go)
 * match them, anywhere in a text: what a page links from an asset server, which its garbage collector must keep.
 */
export const LINKED_FILE = /[a-z0-9][a-z0-9-]{0,47}(?:-[0-9]{1,5}w\.[0-9a-f]{12}\.(?:avif|webp|jpg|png)|\.[0-9a-f]{12}\.glb)/g;

/** Text files: those whose links are searched. */
const isText = (path: string) => /^(?:text\/|application\/(?:json|xml|manifest)|image\/svg|model\/gltf\+json)/.test(contentTypeFor(path));

/** A file to deploy, as the client lists it. */
export interface DeployFileInput {
  path: string;
  sha256: string;
  size: number;
}

export class HostStore {
  private queue: Promise<unknown> = Promise.resolve();
  /** pb-api's hold on finishing deploys (holdLinkedFiles), and the finishes waiting for it to end. */
  private hold: { id: string; timer: NodeJS.Timeout } | undefined;
  private holdWaiters: (() => void)[] = [];
  private readonly deploys = new Map<string, DeployRecord>();
  private readonly sites = new Map<string, SiteRecord>();

  private constructor(
    readonly root: string,
    readonly limits: StoreLimits,
    private readonly now: () => number,
  ) {}

  /** Opens (creating if needed) the store at `root`, with pb-api's hold on deploy finishes if one is still on. */
  static async open(root: string, limits: Partial<StoreLimits> = {}, now: () => number = Date.now): Promise<HostStore> {
    await mkdir(join(root, 'blobs'), { recursive: true });
    await mkdir(join(root, 'sites'), { recursive: true });
    const store = new HostStore(await realpath(root), { ...DEFAULT_LIMITS, ...limits }, now);
    const saved = await readJson(store.holdPath());
    const until = isRecord(saved) && typeof saved.until === 'string' ? Date.parse(saved.until) : NaN;
    if (isRecord(saved) && typeof saved.hold === 'string' && until > now()) store.setHold(saved.hold, until);
    else await rm(store.holdPath(), { force: true });
    return store;
  }

  /** Opens an existing store without creating or changing anything, for `check` and `backup`. */
  static async openExisting(root: string): Promise<HostStore> {
    for (const dir of ['blobs', 'sites']) {
      if (!(await stat(join(root, dir)).then((s) => s.isDirectory(), () => false))) throw new Error(`There is no pb-host store at ${root}.`);
    }
    return new HostStore(await realpath(root), DEFAULT_LIMITS, Date.now);
  }

  /** Runs `task` after every change queued before it, so records are never written by two changes at once. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private siteDir(site: string): string {
    if (!isSiteName(site)) throw new HostError(400, 'bad-site', `${JSON.stringify(site)} is not a valid site name.`);
    return join(this.root, 'sites', site);
  }

  private deployPath(site: string, id: string): string {
    if (!isDeployId(id)) throw new HostError(404, 'not-found', 'There is no such deploy.');
    return join(this.siteDir(site), 'deploys', `${id}.json`);
  }

  /** Where the file with content hash `sha256` is kept. */
  blobPath(sha256: string): string {
    if (!isSha256(sha256)) throw new Error(`not a SHA-256: ${sha256}`);
    return join(this.root, 'blobs', sha256.slice(0, 2), sha256);
  }

  async hasBlob(sha256: string): Promise<boolean> {
    try {
      return (await stat(this.blobPath(sha256))).isFile();
    } catch {
      return false;
    }
  }

  /** Streams the file with content hash `sha256`. */
  openBlob(sha256: string): Readable {
    return createReadStream(this.blobPath(sha256));
  }

  async getSite(site: string): Promise<SiteRecord> {
    const path = join(this.siteDir(site), 'site.json');
    const cached = this.sites.get(site);
    if (cached) return cached;
    const data = await readJson(path);
    const record: SiteRecord = { site, production: null, history: [] };
    if (isRecord(data)) {
      if (isDeployId(data.production)) record.production = data.production;
      if (Array.isArray(data.history)) {
        record.history = data.history
          .filter((entry): entry is { deploy: string; at: string } => isRecord(entry) && isDeployId(entry.deploy) && typeof entry.at === 'string')
          .slice(0, HISTORY_LENGTH);
      }
    }
    this.sites.set(site, record);
    return record;
  }

  async getDeploy(site: string, id: string): Promise<DeployRecord | null> {
    if (!isDeployId(id)) return null;
    const key = `${site}/${id}`;
    const cached = this.deploys.get(key);
    if (cached) return cached;
    const data = await readJson(this.deployPath(site, id));
    if (!isRecord(data) || data.id !== id || data.site !== site || !isRecord(data.files)) return null;
    const record = data as unknown as DeployRecord;
    this.deploys.set(key, record);
    return record;
  }

  /** Every deploy of `site`, newest first. */
  async listDeploys(site: string): Promise<DeployRecord[]> {
    let names: string[];
    try {
      names = await readdir(join(this.siteDir(site), 'deploys'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: DeployRecord[] = [];
    for (const name of names) {
      const id = /^([a-z2-7]{12})\.json$/.exec(name)?.[1];
      if (id === undefined) continue;
      const record = await this.getDeploy(site, id);
      if (record) records.push(record);
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  /** Every site that has a folder, sorted. */
  async listSites(): Promise<string[]> {
    return (await readdir(join(this.root, 'sites'))).filter(isSiteName).sort();
  }

  /**
   * Starts a deploy of `files` and returns it with the hashes the host does not have yet, which the client uploads
   * with `putBlob` before calling `finishDeploy`. The list is checked as a whole first: a bad path, a duplicate, a
   * malformed hash or a limit exceeded refuses the deploy. `deployer` is the user making it, from a verified deploy token,
   * and `tokenIssuedAt` when that token was issued (its `iat`, in seconds).
   */
  async createDeploy(
    site: string,
    input: unknown,
    production: boolean,
    deployer?: string,
    tokenIssuedAt?: number,
  ): Promise<{ deploy: DeployRecord; missing: string[] }> {
    this.siteDir(site);
    const files = this.checkFiles(input);
    return this.serial(async () => {
      let bytes = 0;
      for (const file of Object.values(files)) bytes += file.size;
      const record: DeployRecord = {
        id: newDeployId(),
        site,
        status: 'pending',
        createdAt: new Date(this.now()).toISOString(),
        production,
        fileCount: Object.keys(files).length,
        bytes,
        files,
        ...(deployer !== undefined ? { deployer } : {}),
        ...(deployer !== undefined && tokenIssuedAt !== undefined
          ? { deployerTokenIssuedAt: new Date(tokenIssuedAt * 1000).toISOString() }
          : {}),
      };
      await mkdir(join(this.siteDir(site), 'deploys'), { recursive: true });
      await writeJsonAtomic(this.deployPath(site, record.id), record);
      this.deploys.set(`${site}/${record.id}`, record);
      const missing: string[] = [];
      for (const hash of new Set(Object.values(files).map((file) => file.sha256))) {
        if (!(await this.hasBlob(hash))) missing.push(hash);
      }
      return { deploy: record, missing: missing.sort() };
    });
  }

  private checkFiles(input: unknown): Record<string, DeployFile> {
    if (!Array.isArray(input)) throw new HostError(400, 'bad-request', '"files" must be a list of { path, sha256, size }.');
    const { maxFiles, maxFileBytes, maxDeployBytes } = this.limits;
    if (input.length === 0) throw new HostError(400, 'empty-deploy', 'A deploy needs at least one file.');
    if (input.length > maxFiles) throw new HostError(413, 'too-many-files', `A deploy can have at most ${maxFiles} files; this one has ${input.length}.`);
    const files: Record<string, DeployFile> = Object.create(null) as Record<string, DeployFile>;
    let total = 0;
    for (const entry of input) {
      if (!isRecord(entry)) throw new HostError(400, 'bad-request', 'Each file must be { path, sha256, size }.');
      const { path, sha256, size } = entry;
      const problem = sitePathProblem(path);
      if (problem !== null) throw new HostError(400, 'bad-path', `Cannot deploy ${JSON.stringify(path)}: ${problem}.`);
      const name = path as string;
      if (Object.hasOwn(files, name)) throw new HostError(400, 'duplicate-path', `${name} is listed twice.`);
      if (!isSha256(sha256)) throw new HostError(400, 'bad-hash', `${name} needs its SHA-256 as 64 lowercase hex digits.`);
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new HostError(400, 'bad-size', `${name} needs its size in bytes.`);
      if (size > maxFileBytes) throw new HostError(413, 'file-too-large', `${name} is ${size} bytes; files can be at most ${maxFileBytes}.`);
      total += size;
      if (total > maxDeployBytes) throw new HostError(413, 'deploy-too-large', `The deploy is over the limit of ${maxDeployBytes} bytes.`);
      files[name] = { sha256, size };
    }
    return files;
  }

  /**
   * Stores one file of a pending deploy. Only a hash the deploy lists is accepted, and only with exactly its listed
   * size, so the host never stores anything no deploy asked for. The bytes are written to a temporary file while
   * being hashed, and renamed into place only if they match.
   */
  async putBlob(site: string, id: string, sha256: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    const deploy = await this.getDeploy(site, id);
    if (!deploy) throw new HostError(404, 'not-found', 'There is no such deploy.');
    if (deploy.status !== 'pending') throw new HostError(409, 'deploy-finished', 'This deploy is finished; start a new one to change files.');
    if (!isSha256(sha256)) throw new HostError(400, 'bad-hash', 'Files are named by their SHA-256, as 64 lowercase hex digits.');
    const expected = Object.values(deploy.files).find((file) => file.sha256 === sha256);
    if (!expected) throw new HostError(400, 'not-in-deploy', 'This deploy does not list a file with that hash.');
    const target = this.blobPath(sha256);
    if (await this.hasBlob(sha256)) {
      // Nothing to store, but read the body so the connection can be reused.
      for await (const _chunk of body) void _chunk;
      return;
    }
    await mkdir(join(this.root, 'blobs', sha256.slice(0, 2)), { recursive: true });
    const temp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
    const handle = await open(temp, 'wx');
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > expected.size) throw new HostError(413, 'size-mismatch', `The file is larger than the ${expected.size} bytes the deploy listed.`);
        hash.update(chunk);
        await handle.write(chunk);
      }
      await handle.close();
      if (size !== expected.size) throw new HostError(400, 'size-mismatch', `The file is ${size} bytes, not the ${expected.size} the deploy listed.`);
      if (hash.digest('hex') !== sha256) throw new HostError(400, 'hash-mismatch', 'The file does not match its SHA-256.');
      await rename(temp, target);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temp, { force: true });
      throw error;
    }
  }

  /**
   * Finishes a pending deploy once all its files have arrived: it becomes `ready` and its preview is served. If it
   * was started for production, it also goes live. Then old deploys and unused files are cleaned up.
   */
  async finishDeploy(site: string, id: string): Promise<DeployRecord> {
    const deadline = Date.now() + this.limits.holdWaitMs;
    let record: DeployRecord | undefined;
    while ((record = await this.finishUnlessHeld(site, id)) === undefined) await this.holdEnded(deadline);
    // Cleaning up is housekeeping: the deploy is finished either way, and the next prune tries again.
    await this.prune().catch(() => undefined);
    return record;
  }

  /** finishDeploy's work, or undefined while pb-api holds deploys back. */
  private finishUnlessHeld(site: string, id: string): Promise<DeployRecord | undefined> {
    return this.serial(async () => {
      const deploy = await this.getDeploy(site, id);
      if (!deploy) throw new HostError(404, 'not-found', 'There is no such deploy.');
      if (deploy.status === 'ready') return deploy;
      if (this.hold !== undefined) return undefined;
      const missing: string[] = [];
      for (const hash of new Set(Object.values(deploy.files).map((file) => file.sha256))) {
        if (!(await this.hasBlob(hash))) missing.push(hash);
      }
      if (missing.length > 0) {
        throw new HostError(409, 'missing-files', `${missing.length} file(s) have not been uploaded yet.`, { missing: missing.sort() });
      }
      const ready: DeployRecord = { ...deploy, ...(await this.inspect(deploy)), status: 'ready', finishedAt: new Date(this.now()).toISOString() };
      await writeJsonAtomic(this.deployPath(site, id), ready);
      this.deploys.set(`${site}/${id}`, ready);
      if (ready.production) await this.writeProduction(site, id);
      return ready;
    });
  }

  /** Resolves when the hold ends; refuses, for the client to try again, at the deadline. */
  private holdEnded(deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.hold === undefined) return resolve();
      const timer = setTimeout(() => {
        this.holdWaiters = this.holdWaiters.filter((waiter) => waiter !== done);
        reject(new HostError(503, 'deploy-held', 'Deploys are held for a moment while unused images are collected; finish the deploy again shortly.'));
      }, Math.max(0, deadline - Date.now()));
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.holdWaiters.push(done);
    });
  }

  /** A deploy's `_headers`, read into its pages' headers, and the files it links. */
  private async inspect(deploy: DeployRecord): Promise<Pick<DeployRecord, 'headers' | 'warnings' | 'linkedFiles'>> {
    const result: Pick<DeployRecord, 'headers' | 'warnings' | 'linkedFiles'> = { linkedFiles: await this.scanLinks(deploy) };
    const file = deploy.files['_headers'];
    if (file === undefined) return result;
    if (file.size > MAX_HEADERS_BYTES) return { ...result, warnings: [`_headers is over ${MAX_HEADERS_BYTES} bytes, so it is not read.`] };
    const text = await readFile(this.blobPath(file.sha256), 'utf8');
    const { headers, warnings } = readHeadersFile(text, (path) => {
      const segments = pathSegments(path);
      return segments === undefined ? undefined : resolveFile(deploy.files, segments, path.endsWith('/') && segments.length > 0);
    });
    return { ...result, headers, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * The asset pipeline's file names the deploy's text files mention, sorted. An unfinished deploy's files not uploaded
   * yet are skipped; any other failure to read one, a finished deploy's missing file included, fails, so pb-api never
   * sends a partial list.
   */
  private async scanLinks(deploy: DeployRecord): Promise<string[]> {
    const names = new Set<string>();
    for (const [path, file] of Object.entries(deploy.files)) {
      if (!isText(path)) continue;
      let text: string;
      try {
        text = await readFile(this.blobPath(file.sha256), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && deploy.status !== 'ready') continue;
        throw error;
      }
      for (const match of text.matchAll(LINKED_FILE)) names.add(match[0]);
    }
    return [...names].sort();
  }

  /**
   * Every asset pipeline file a kept deploy of any site links (production, previews and unfinished ones), in all
   * (`files`) and by site (`sites`): what pb-api adds to the asset garbage collector's live set, each site's for the
   * assets of its members and its deployers alone, those of deploys without a deployer for everyone's. A deploy
   * finished before the host recorded them is read once and remembered; an unfinished one is read each time.
   */
  linkedFiles(): Promise<LinkedFiles> {
    return this.serial(() => this.collectLinkedFiles());
  }

  /**
   * linkedFiles, and a hold on finishing deploys from the moment it is read, so no deploy goes live linking a file
   * the list leaves out while pb-api's garbage collection mark is under way. The hold lasts until releaseHold with its
   * id, or `holdMs`, so a pb-api that never releases it cannot stop deploys for long. A new hold replaces one in place.
   * The answer has `holdMs` too: pb-api's mark must be over before then.
   */
  holdLinkedFiles(): Promise<LinkedFiles & { hold: string; holdMs: number }> {
    return this.serial(async () => {
      const linked = await this.collectLinkedFiles();
      const hold = randomBytes(9).toString('base64url');
      const until = this.now() + this.limits.holdMs;
      // On disk first, so a restarted host holds on until it ends.
      await writeJsonAtomic(this.holdPath(), { hold, until: new Date(until).toISOString() });
      this.endHold();
      this.setHold(hold, until);
      return { ...linked, hold, holdMs: this.limits.holdMs };
    });
  }

  private holdPath(): string {
    return join(this.root, 'gc-hold.json');
  }

  private setHold(id: string, until: number): void {
    const timer = setTimeout(() => this.endHold(), Math.max(0, until - this.now()));
    timer.unref();
    this.hold = { id, timer };
  }

  /** Ends the hold `id`, if it is the one in place, and lets the finishes waiting for it go on. */
  releaseHold(id: string): boolean {
    if (this.hold?.id !== id) return false;
    this.endHold();
    return true;
  }

  private endHold(): void {
    if (this.hold === undefined) return;
    clearTimeout(this.hold.timer);
    this.hold = undefined;
    // After the changes queued before, and unless a newer hold has taken its place. A file left behind is a hold
    // honoured after a restart until it ends.
    void this.serial(async () => {
      if (this.hold === undefined) await rm(this.holdPath(), { force: true });
    }).catch(() => undefined);
    const waiters = this.holdWaiters;
    this.holdWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private async collectLinkedFiles(): Promise<LinkedFiles> {
    const names = new Set<string>();
    const sites: Record<string, SiteLinks> = {};
    const sorted = (set: Set<string>) => [...set].sort();
    for (const site of await this.listSites()) {
      const own = new Set<string>();
      const deployers = new Set<string>();
      const unscoped = new Set<string>();
      const byDeployer = new Map<string, { at: string; issuedAt?: string; files: string[] }[]>();
      for (const deploy of await this.listDeploys(site)) {
        let linked = deploy.linkedFiles;
        if (linked === undefined) {
          linked = await this.scanLinks(deploy);
          if (deploy.status === 'ready') this.deploys.set(`${site}/${deploy.id}`, { ...deploy, linkedFiles: linked });
        }
        if (linked.length === 0) continue;
        if (deploy.deployer !== undefined) {
          deployers.add(deploy.deployer);
          const theirs = byDeployer.get(deploy.deployer) ?? [];
          const issuedAt = deploy.deployerTokenIssuedAt;
          theirs.push({ at: deploy.createdAt, ...(issuedAt !== undefined ? { issuedAt } : {}), files: linked });
          byDeployer.set(deploy.deployer, theirs);
        }
        for (const name of linked) {
          own.add(name);
          if (deploy.deployer === undefined) unscoped.add(name);
        }
      }
      for (const name of own) names.add(name);
      if (own.size === 0) continue;
      const each = [...byDeployer].sort(([a], [b]) => a.localeCompare(b));
      const byDeployerOut = Object.fromEntries(
        each.map(([sub, deploys]) => {
          const seen = new Set<string>();
          deploys.sort((a, b) => a.at.localeCompare(b.at));
          const eras = deploys.map(({ at, issuedAt, files }) => {
            const fresh = sorted(new Set(files.filter((name) => !seen.has(name))));
            for (const name of fresh) seen.add(name);
            return { at, ...(issuedAt !== undefined ? { issuedAt } : {}), files: fresh };
          });
          return [sub, eras];
        }),
      );
      sites[site] = { files: sorted(own), deployers: sorted(deployers), unscoped: sorted(unscoped), byDeployer: byDeployerOut };
    }
    return { files: [...names].sort(), sites };
  }

  /** Makes a finished deploy live: promoting a preview, or rolling back to an earlier deploy. */
  setProduction(site: string, id: string): Promise<SiteRecord> {
    return this.serial(async () => {
      const deploy = await this.getDeploy(site, id);
      if (!deploy) throw new HostError(404, 'not-found', 'There is no such deploy.');
      if (deploy.status !== 'ready') throw new HostError(409, 'deploy-pending', 'This deploy is not finished, so it cannot go live.');
      return this.writeProduction(site, id);
    });
  }

  /** Points production at `id`. Must run inside `serial`. */
  private async writeProduction(site: string, id: string): Promise<SiteRecord> {
    const current = await this.getSite(site);
    const next: SiteRecord = {
      site,
      production: id,
      history: [{ deploy: id, at: new Date(this.now()).toISOString() }, ...current.history].slice(0, HISTORY_LENGTH),
    };
    await mkdir(this.siteDir(site), { recursive: true });
    await writeJsonAtomic(join(this.siteDir(site), 'site.json'), next);
    this.sites.set(site, next);
    return next;
  }

  /**
   * Deletes what is no longer needed: unfinished deploys older than `pendingTtlMs`, finished deploys beyond the
   * newest `keepDeploys` of each site (production is always kept), and stored files no remaining deploy lists that
   * are older than `pendingTtlMs` (a younger one may belong to a deploy that is still being uploaded).
   */
  prune(): Promise<{ deploys: number; blobs: number }> {
    return this.serial(async () => {
      const now = this.now();
      const { keepDeploys, pendingTtlMs } = this.limits;
      const referenced = new Set<string>();
      let removedDeploys = 0;
      for (const site of await this.listSites()) {
        const { production } = await this.getSite(site);
        let kept = 0;
        for (const deploy of await this.listDeploys(site)) {
          const age = now - Date.parse(deploy.createdAt);
          const expired = deploy.status === 'pending' ? age > pendingTtlMs : deploy.id !== production && kept >= keepDeploys;
          if (deploy.status === 'ready' && deploy.id !== production) kept += 1;
          if (expired) {
            await rm(this.deployPath(site, deploy.id), { force: true });
            this.deploys.delete(`${site}/${deploy.id}`);
            removedDeploys += 1;
            continue;
          }
          for (const file of Object.values(deploy.files)) referenced.add(file.sha256);
        }
      }
      let removedBlobs = 0;
      for (const prefix of await readdir(join(this.root, 'blobs'))) {
        if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
        const dir = join(this.root, 'blobs', prefix);
        for (const name of await readdir(dir)) {
          const base = name.replace(/\.tmp-[0-9a-f]+$/, '');
          if (!isSha256(base) || referenced.has(name)) continue;
          const path = join(dir, name);
          try {
            if (now - (await stat(path)).mtimeMs <= pendingTtlMs) continue;
            await rm(path, { force: true });
            removedBlobs += 1;
          } catch {
            // Gone already, or not removable: try again next time.
          }
        }
      }
      return { deploys: removedDeploys, blobs: removedBlobs };
    });
  }
}
