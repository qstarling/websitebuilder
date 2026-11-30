/**
 * The production build in a real browser: the layout solver, split out of the first chunk, loads
 * on its own after the editor starts, and the Layout section says so when it cannot; the vector
 * geometry loads only for a vector, and the editor carries on without it.
 * editor.browser.test.ts drives the dev server, which serves every module on its own and so cannot
 * catch a broken chunk. Like that test, it needs Chromium, or SKIP_BROWSER=1 to skip.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser | undefined;
let server: PreviewServer | undefined;
let outDir = '';

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
  }
  outDir = await mkdtemp(join(tmpdir(), 'editor-build-'));
  const config = { root, configFile: join(root, 'vite.config.ts'), logLevel: 'error' as const };
  await build({ ...config, build: { outDir, emptyOutDir: true } });
  server = await preview({ ...config, build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

/** A fresh page on the built editor, listing the scripts it requests and the errors it logs. */
async function openEditor(options: { blockSolver?: boolean; blockVector?: boolean } = {}) {
  const page = await (await browser!.newContext()).newPage();
  const scripts: string[] = [];
  const errors: string[] = [];
  page.on('request', (request) => { if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname); });
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  if (options.blockSolver) await page.route('**/assets/layout-solver-*.js', (route) => route.abort());
  if (options.blockVector) await page.route('**/assets/vector-geometry-*.js', (route) => route.abort());
  await page.goto(server!.resolvedUrls!.local[0]!);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
  return { page, scripts, errors };
}

describe('editor build', () => {
  it('loads the layout solver in a chunk of its own, after the editor starts', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, errors } = await openEditor();
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/layout-solver-'))).toBe(true);
    // The first chunk and the solver, nothing else.
    expect(scripts.filter((path) => path.startsWith('/assets/'))).toHaveLength(2);

    // Elements can be pinned only once the solver has placed them.
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').click();
    await page.getByRole('button', { name: 'Position freely' }).click();
    await page.locator('.layout-section input[type="number"]').first().waitFor();
    expect(errors).toEqual([]);
    await page.context().close();
  });

  it('says so in the Layout section when the solver cannot load', async (context) => {
    if (!browser) return context.skip();
    const { page } = await openEditor({ blockSolver: true });
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').click();
    await expect.poll(() => page.locator('.layout-section .layout-note').textContent()).toContain('Layout tools could not load');
    await page.context().close();
  });

  it('fetches the vector tools only for a vector, and keeps the layout tools when they cannot load', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts } = await openEditor({ blockVector: true });
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/layout-solver-'))).toBe(true);
    expect(scripts.some((path) => path.startsWith('/assets/vector-geometry-'))).toBe(false);
    await page.getByRole('button', { name: '+ vector' }).click();
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/vector-geometry-'))).toBe(true);
    await expect.poll(() => page.locator('.vector-panel .layout-note').first().textContent()).toContain('Vector tools could not load');
    // The rest of the editor carries on: the vector can still be placed and drawn by the renderer.
    await page.getByRole('button', { name: 'Position freely' }).click();
    await page.locator('.layout-section input[type="number"]').first().waitFor();
    expect(await page.frameLocator('iframe[title="Page canvas"]').locator('svg.pb-vector').count()).toBe(1);
    await page.context().close();
  });
});
