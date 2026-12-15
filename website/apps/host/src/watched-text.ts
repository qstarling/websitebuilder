/**
 * A small text the host reads again while it runs, so a change needs no restart: a file (the deploy keys, a domain
 * map) or a URL (pb-api's domain map). Every 30 seconds it is read and its text compared: an edit that keeps a file's
 * size and modification time (`cp -p`, a Kubernetes ConfigMap's symlink swap) is seen too. A text that cannot be read
 * or parsed keeps the value read last, and is counted and reported once, however many checks see it.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';

export interface Watched<T> {
  current(): T;
  /** How many reloads failed, for the `…_reload_failures_total` metrics. */
  reloadFailures(): number;
  /** Stops checking. */
  close(): void;
}

export interface WatchOptions {
  /** How often the text is checked, in milliseconds (default 30 s). */
  intervalMs?: number;
  /** Told about a reload that failed; the last value stays in use. */
  onError?: (error: Error) => void;
}

export interface UrlOptions extends WatchOptions {
  /** Sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Where the last good text is kept, for a start while the URL cannot be reached. */
  cachePath: string;
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1 << 20;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

/**
 * Checks `read` every interval from `start`; `check` runs one check now (or joins the one running). Closing aborts
 * the check running, whose outcome is then dropped.
 */
function poll<T>(
  read: (signal: AbortSignal) => Promise<string>,
  parse: (text: string) => T,
  start: { text?: string; value: T },
  options: WatchOptions & { accepted?: (text: string) => Promise<void> },
): { watched: Watched<T>; check(): Promise<void> } {
  let { text, value } = start;
  let failures = 0;
  // What the last failed check saw, its text or its error, so a text left broken is counted once.
  let failed: string | undefined;
  const fail = (seen: string, error: unknown) => {
    if (seen === failed) return;
    failed = seen;
    failures += 1;
    options.onError?.(asError(error));
  };
  const stop = new AbortController();
  const checkOnce = async (): Promise<void> => {
    let next: string;
    try {
      next = await read(stop.signal);
    } catch (error) {
      return stop.signal.aborted ? undefined : fail(`error: ${message(error)}`, error);
    }
    // An unchanged text is a success too: a failure seen before it is counted again when it comes back.
    if (next === text) return void (failed = undefined);
    if (next === failed || stop.signal.aborted) return;
    try {
      value = parse(next);
    } catch (error) {
      return fail(next, error);
    }
    text = next;
    failed = undefined;
    await options.accepted?.(next);
  };
  let running: Promise<void> | undefined;
  const check = () => (running ??= checkOnce().finally(() => (running = undefined)));
  const timer = setInterval(() => void check(), options.intervalMs ?? 30_000);
  timer.unref();
  const close = () => {
    clearInterval(timer);
    stop.abort();
  };
  return { watched: { current: () => value, reloadFailures: () => failures, close }, check };
}

/** Reads and parses the file of `what`, throwing a message to show when it cannot, then keeps it current. */
export async function watchFile<T>(what: string, path: string, parse: (text: string) => T, options: WatchOptions = {}): Promise<Watched<T>> {
  let start: { text: string; value: T };
  try {
    const text = await readFile(path, 'utf8');
    start = { text, value: parse(text) };
  } catch (error) {
    throw new Error(`Cannot use ${what} ${path}: ${message(error)}`);
  }
  return poll((signal) => readFile(path, { encoding: 'utf8', signal }), parse, start, options).watched;
}

/** Reads a response's body as text, refusing one over `MAX_BYTES`. */
async function readCapped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error(`The answer is over ${MAX_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Fetches `url`, sending the ETag of the last answer, whose text a 304 repeats. */
function urlReader(url: string, options: UrlOptions): (signal: AbortSignal) => Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let last: { etag: string; text: string } | undefined;
  return async (signal) => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (last !== undefined) headers['if-none-match'] = last.etag;
    const response = await fetchImpl(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 304 && last !== undefined) return last.text;
      throw new Error(`${url} answered ${response.status}.`);
    }
    const text = await readCapped(response);
    const etag = response.headers.get('etag');
    last = etag === null ? undefined : { etag, text };
    return text;
  };
}

/** Writes a file whole, by rename, so a crash never leaves half of it. */
async function writeWhole(path: string, text: string): Promise<void> {
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}

/**
 * Fetches `url` and keeps it current. When it cannot be fetched at the start, the cached text is used, or `empty`:
 * the failure is reported and counted, and the host starts all the same.
 */
export async function watchUrl<T>(url: string, parse: (text: string) => T, empty: T, options: UrlOptions): Promise<Watched<T>> {
  let start: { text?: string; value: T } = { value: empty };
  try {
    const text = await readFile(options.cachePath, 'utf8');
    start = { text, value: parse(text) };
  } catch {
    // A cache that cannot be read or parsed is as good as none.
  }
  const accepted = (text: string) =>
    writeWhole(options.cachePath, text).catch((error: unknown) =>
      options.onError?.(new Error(`Cannot write the cache ${options.cachePath}: ${message(error)}`)));
  const { watched, check } = poll(urlReader(url, options), parse, start, { ...options, accepted });
  await check();
  return watched;
}
