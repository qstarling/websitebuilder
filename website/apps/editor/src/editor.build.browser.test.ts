/**
 * The production build in a real browser: the layout solver, split out of the first chunk, loads
 * on its own after the editor starts, and the Layout section says so when it cannot; the vector
 * geometry loads only for a vector, and the editor carries on without it; the first chunk stays under its budget, and
 * three.js (with the scene module) loads only when a scene's 3D view opens.
 * editor.browser.test.ts drives the dev server, which serves every module on its own and so cannot
 * catch a broken chunk. Like that test, it needs Chromium, or SKIP_BROWSER=1 to skip.
 */
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { createEmptyDocument } from '@portfolio-blog/document';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser | undefined;
let server: PreviewServer | undefined;
let outDir = '';

beforeAll(async () => {
  try {
    // WebGL in software, for the 3D view.
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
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

  it('keeps the first chunk under 450 KB, with three.js, the scene panel and publishing in chunks of their own', async (context) => {
    if (!browser) return context.skip();
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const entry = /<script type="module" crossorigin src="\/assets\/(index-[^"]+\.js)"/.exec(html)?.[1];
    expect(entry).toBeDefined();
    const size = (await stat(join(outDir, 'assets', entry!))).size;
    expect(size).toBeLessThan(450_000);
    const chunks = await readdir(join(outDir, 'assets'));
    expect(chunks.some((name) => /^scene-3d-.*\.js$/.test(name))).toBe(true);
    expect(chunks.some((name) => /^ScenePanel-.*\.js$/.test(name))).toBe(true);
    // three.js is not in the first chunk, nor the publishing engine (publishSite's errors name this code).
    const first = await readFile(join(outDir, 'assets', entry!), 'utf8');
    expect(first).not.toContain('WebGLRenderer');
    expect(first).not.toContain('missing-scene-runtime');
  });

  it('fetches three.js only when a scene\'s 3D view opens', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, errors } = await openEditor();
    const cube = await readFile(fileURLToPath(new URL('../../../packages/scene-runtime/test/fixtures/cube.glb', import.meta.url)));
    await page.route('http://127.0.0.1:8787/**', (route) => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: cube }));
    const doc = {
      ...createEmptyDocument(),
      pages: { home: { id: 'home', route: '/', title: 'Home' } },
      nodes: { cube: { id: 'cube', type: 'model3d', parentId: 'home', properties: { sceneId: 's', label: 'Cube' } } },
      assets: { 'model-s': { id: 'model-s', type: 'model', url: 'http://127.0.0.1:8787/files/cube.glb' } },
      scenes: { s: { id: 's', modelAssetId: 'model-s', camera: { type: 'perspective' } } },
    };
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.locator('.modal textarea').fill(JSON.stringify(doc));
    await page.getByRole('button', { name: 'Import as new project' }).click();
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="cube"]').click();
    await page.getByRole('button', { name: 'Open 3D view…' }).waitFor();
    expect(scripts.some((path) => path.startsWith('/assets/ScenePanel-'))).toBe(true);
    expect(scripts.some((path) => path.startsWith('/assets/scene-3d-'))).toBe(false);
    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/scene-3d-'))).toBe(true);
    await expect.poll(() => page.locator('.scene-stage').getAttribute('data-scene-camera'), { timeout: 20_000 }).not.toBeNull();
    expect(errors).toEqual([]);
    await page.context().close();
  });
});
