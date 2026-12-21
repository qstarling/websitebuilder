/**
 * The test vectors in a real browser's WebCrypto, which visitors' pages use, and with LOCK_BENCH=1 a benchmark that
 * logs how long one PBKDF2-SHA256 derivation takes at each iteration count, to choose the default. Needs Chromium
 * (`pnpm exec playwright install chromium`); without it the tests fail, saying how to install it, unless
 * SKIP_BROWSER=1 is set. PB_BROWSER=firefox or PB_BROWSER=webkit runs them on that engine, as CI's browser matrix does.
 * DevTools CPU throttling does not slow WebCrypto, which runs natively, so phone timings need the page on a phone.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from 'esbuild';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const skipBrowser = process.env.SKIP_BROWSER === '1';
const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;
const vectorsJson = readFileSync(new URL('../test/vectors.json', import.meta.url), 'utf8');
let browser: Browser | undefined;
let launchError: unknown;
let server: Server;
let page: Page;

/** The package and its internals as one script that sets `window.pbLock`, as a published page would load it. */
async function bundle(): Promise<string> {
  const result = await build({
    stdin: {
      contents: "export * from './index.ts'; export { sealWith } from './envelope.ts'; export { contentKey, deriveSeed, kdfInput } from './kdf.ts';",
      resolveDir: new URL('.', import.meta.url).pathname,
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    globalName: 'pbLock',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0].text;
}

beforeAll(async () => {
  try {
    if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
    browser = await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (skipBrowser) console.warn(`\n[lock.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
    return;
  }
  // WebCrypto needs a secure context, which http://127.0.0.1 is.
  server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>lock</title>'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.addScriptTag({ content: await bundle() });
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
});

beforeEach((context) => {
  if (browser) return;
  if (skipBrowser) {
    context.skip();
    return;
  }
  throw new Error(
    `${engine} could not be launched, so the lock's browser tests cannot run. Install it with `
    + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
    + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
  );
});

describe(`locks in ${engine}`, () => {
  it('derives, seals and opens every test vector byte for byte', async () => {
    const results = await page.evaluate(async (json) => {
      const lock = (window as unknown as { pbLock: typeof import('./index') & typeof import('./kdf') & typeof import('./envelope') }).pbLock;
      const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      const bytes = (text: string) => new Uint8Array(text.match(/../g)!.map((pair) => parseInt(pair, 16)));
      const out = [];
      for (const vector of JSON.parse(json).vectors) {
        const seed = await lock.deriveSeed(lock.kdfInput(vector), bytes(vector.salt), vector.iterations);
        const salt = btoa(String.fromCharCode(...bytes(vector.salt))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const header = {
          v: 1 as const, game: vector.game, mode: vector.mode, ...(vector.mode === 'recall' ? { start: vector.start } : {}),
          secret: vector.passphrase === undefined ? 'none' as const : 'passphrase' as const,
          kdf: { alg: 'PBKDF2-SHA256' as const, iter: vector.iterations }, salt, plies: vector.moves.length,
        };
        const sealed = await lock.sealWith({ header, blockId: vector.blockId, key: await lock.contentKey(seed) }, vector.markdown, bytes(vector.iv));
        const attempt = { blockId: vector.blockId, moves: vector.moves, passphrase: vector.passphrase, start: vector.mode === 'recall' ? undefined : vector.start };
        const opened = await lock.unlock(sealed, attempt).catch((error: { code: string }) => error.code);
        out.push({ seed: hex(seed), ct: sealed.content.ct, opened });
      }
      return out;
    }, vectorsJson);
    const { vectors } = JSON.parse(vectorsJson) as { vectors: { iterations: number; markdown: string; expected: { seed: string; ct: string } }[] };
    // Below the lowest iteration count a lock may use, the page refuses to derive.
    const opened = (vector: (typeof vectors)[number]) => (vector.iterations < 100_000 ? 'invalid-input' : vector.markdown);
    expect(results).toEqual(vectors.map((vector) => ({ seed: vector.expected.seed, ct: vector.expected.ct, opened: opened(vector) })));
  });

  it('refuses a wrong line in the page too', async () => {
    const code = await page.evaluate(async () => {
      const lock = (window as unknown as { pbLock: typeof import('./index') }).pbLock;
      const spec = { game: 'tictactoe' as const, mode: 'recall' as const, blockId: 'b', start: '.........:x', moves: ['4', '0'], iterations: lock.ITERATIONS.min };
      const envelope = await lock.sealContent(await lock.createLock(spec), 'x');
      return lock.unlock(envelope, { blockId: 'b', moves: ['4', '1'] }).then(() => 'opened', (error: { code: string }) => error.code);
    });
    expect(code).toBe('wrong-solution');
  });

  it.runIf(process.env.LOCK_BENCH === '1')('benchmarks one PBKDF2-SHA256 derivation per iteration count', async () => {
    const timings = await page.evaluate(async () => {
      const lock = (window as unknown as { pbLock: typeof import('./kdf') }).pbLock;
      const input = new TextEncoder().encode('benchmark');
      const salt = new Uint8Array(16);
      const out: Record<number, number> = {};
      for (const iterations of [100_000, 300_000, 1_000_000]) {
        const runs: number[] = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          await lock.deriveSeed(input, salt, iterations);
          runs.push(performance.now() - start);
        }
        out[iterations] = Math.round(runs.sort((a, b) => a - b)[2]);
      }
      return out;
    });
    console.log(`[lock.browser.test] ${engine}: median ms per derivation`, timings);
    expect(Object.keys(timings)).toHaveLength(3);
  });
});
