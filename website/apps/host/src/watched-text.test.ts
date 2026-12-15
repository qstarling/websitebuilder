import { readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchUrl, type Watched } from './watched-text.js';
import { tempDir } from './test/helpers.js';

const URL_ = 'https://api.example/api/v1/host/domains';

/** A fake pb-api: answers from `next`, and records each request's headers and signal. */
function fakeApi() {
  const seen: { headers: Headers; signal: AbortSignal | null | undefined }[] = [];
  const api = {
    seen,
    next: (): Promise<Response> | Response => new Response('a', { headers: { etag: '"a"' } }),
    fetch: (async (_url: string, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), signal: init?.signal });
      return api.next();
    }) as unknown as typeof fetch,
  };
  return api;
}

/** Parses only texts of lowercase letters, as their uppercase. */
const parse = (text: string) => {
  if (!/^[a-z]+$/.test(text)) throw new Error(`cannot parse ${JSON.stringify(text.slice(0, 20))}`);
  return text.toUpperCase();
};

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function watch(api: ReturnType<typeof fakeApi>, errors: Error[] = [], cache?: string): Promise<{ watched: Watched<string>; cachePath: string }> {
  const root = await tempDir();
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const cachePath = join(root, 'cache.json');
  if (cache !== undefined) await writeFile(cachePath, cache);
  const watched = await watchUrl(URL_, parse, '', { intervalMs: 10, token: 'secret', cachePath, fetchImpl: api.fetch, onError: (error) => errors.push(error) });
  cleanup.push(() => watched.close());
  return { watched, cachePath };
}

describe('a watched URL', () => {
  it('is fetched with the token, then polled with its ETag, and cached', async () => {
    const api = fakeApi();
    const { watched, cachePath } = await watch(api);
    expect(watched.current()).toBe('A');
    expect(api.seen[0]!.headers.get('authorization')).toBe('Bearer secret');
    expect(api.seen[0]!.headers.get('if-none-match')).toBeNull();
    expect(api.seen[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(await readFile(cachePath, 'utf8')).toBe('a');

    api.next = () => new Response(null, { status: 304 });
    await vi.waitFor(() => expect(api.seen.length).toBeGreaterThan(2));
    expect(api.seen.at(-1)!.headers.get('if-none-match')).toBe('"a"');
    expect(watched.current()).toBe('A');

    api.next = () => new Response('b', { headers: { etag: '"b"' } });
    await vi.waitFor(() => expect(watched.current()).toBe('B'));
    await vi.waitFor(async () => expect(await readFile(cachePath, 'utf8')).toBe('b'));
    expect(watched.reloadFailures()).toBe(0);
  });

  it('keeps the last value through errors, timeouts and broken answers, counting each once', async () => {
    const api = fakeApi();
    const errors: Error[] = [];
    const { watched, cachePath } = await watch(api, errors);
    api.next = () => new Response('down', { status: 500 });
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(1));
    await sleep(50); // more checks
    expect(watched.reloadFailures()).toBe(1);
    expect(errors[0]!.message).toContain('500');

    api.next = () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(2));
    expect(errors[1]!.message).toContain('timeout');

    api.next = () => new Response('BROKEN', { headers: { etag: '"x"' } });
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(3));
    await sleep(50);
    expect(watched.reloadFailures()).toBe(3);
    expect(watched.current()).toBe('A');
    expect(await readFile(cachePath, 'utf8')).toBe('a');
  });

  it('counts a failure again after a check that succeeded unchanged', async () => {
    const api = fakeApi();
    const { watched } = await watch(api);
    api.next = () => new Response('down', { status: 500 });
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(1));
    api.next = () => new Response(null, { status: 304 });
    const seen = api.seen.length;
    await vi.waitFor(() => expect(api.seen.length).toBeGreaterThan(seen + 1));
    api.next = () => new Response('down', { status: 500 });
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(2));
  });

  it('stops a check that is running when closed', async () => {
    const api = fakeApi();
    const errors: Error[] = [];
    const { watched } = await watch(api, errors);
    api.next = () => new Promise(() => undefined);
    const seen = api.seen.length;
    await vi.waitFor(() => expect(api.seen.length).toBe(seen + 1));
    watched.close();
    expect(api.seen.at(-1)!.signal!.aborted).toBe(true);
    await sleep(20);
    expect(errors).toEqual([]);
  });

  it('refuses an answer over 1 MiB', async () => {
    const api = fakeApi();
    const { watched } = await watch(api);
    api.next = () => new Response('b'.repeat((1 << 20) + 1));
    await vi.waitFor(() => expect(watched.reloadFailures()).toBe(1));
    expect(watched.current()).toBe('A');
  });

  it('starts from the cache, or empty, when the URL fails at the start', async () => {
    const api = fakeApi();
    api.next = () => Promise.reject(new TypeError('fetch failed'));
    const errors: Error[] = [];
    const cached = await watch(api, errors, 'c');
    expect(cached.watched.current()).toBe('C');
    expect(cached.watched.reloadFailures()).toBe(1);
    expect(errors[0]!.message).toBe('fetch failed');

    const empty = await watch(api, [], 'NOT VALID');
    expect(empty.watched.current()).toBe('');
    expect(empty.watched.reloadFailures()).toBe(1);

    api.next = () => new Response('d');
    await vi.waitFor(() => expect(empty.watched.current()).toBe('D'));
  });
});
