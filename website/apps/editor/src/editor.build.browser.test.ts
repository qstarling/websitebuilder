/**
 * The production build in a real browser: the layout solver, split out of the first chunk, loads
 * on its own after the editor starts, and the Layout section says so when it cannot; the vector
 * geometry loads only for a vector, and the editor carries on without it; the first chunk stays under its budget, and
 * three.js (with the scene module) loads only when a scene's 3D view opens, and the Site tab's panel only when the tab does;
 * the local safety net loads once the editor is idle, and its dialogs only when shown.
 * editor.browser.test.ts drives the dev server, which serves every module on its own and so cannot
 * catch a broken chunk. Like that test, it needs Chromium, or SKIP_BROWSER=1 to skip.
 *
 * It serves the editor's own build, dist/, which turbo builds before this package's tests (see turbo.json),
 * rather than building it again here: a second production build of three.js and the scene runtime took most of
 * a minute on a loaded machine and hit the setup's timeout. Run `pnpm build` first when running vitest directly.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { throttle } from './test/browser-throttle';
import { preview, type PreviewServer } from 'vite';
import { createEmptyDocument } from '@portfolio-blog/document';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUBE } from '../test/cube';

const root = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser | undefined;
let server: PreviewServer | undefined;
const outDir = join(root, 'dist');

beforeAll(async () => {
  try {
    // WebGL in software, for the 3D view.
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
  }
  if (!existsSync(join(outDir, 'index.html'))) throw new Error('apps/editor/dist has no build: run `pnpm build` first.');
  const config = { root, configFile: join(root, 'vite.config.ts'), logLevel: 'error' as const };
  server = await preview({ ...config, build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** A fresh page on the built editor, listing the scripts it requests and the errors it logs. */
async function openEditor(options: { blockSolver?: boolean; blockVector?: boolean } = {}) {
  const page = await (await browser!.newContext()).newPage();
  await throttle(page);
  const scripts: string[] = [];
  /** Everything else the page fetched, with how the server typed it: the scene module's Wasm among them. */
  const fetched: { path: string; type: string }[] = [];
  const errors: string[] = [];
  page.on('request', (request) => { if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname); });
  page.on('response', (response) => {
    if (response.request().resourceType() !== 'script') fetched.push({ path: new URL(response.url()).pathname, type: response.headers()['content-type'] ?? '' });
  });
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  if (options.blockSolver) await page.route('**/assets/layout-solver-*.js', (route) => route.abort());
  if (options.blockVector) await page.route('**/assets/vector-geometry-*.js', (route) => route.abort());
  await page.goto(server!.resolvedUrls!.local[0]!);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
  return { page, scripts, fetched, errors };
}

/** Imports a document whose page shows the cube in a 3D element, served from the asset server, and selects it. */
async function selectCube(page: Page): Promise<void> {
  await page.route('http://127.0.0.1:8787/**', (route) => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: CUBE }));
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
}

/**
 * `entry` and the chunks it imports statically (`import{…}from"./x.js"`, not `import("./x.js")`), transitively, with
 * `preloaded` (the page's modulepreload links): every chunk the browser fetches before the editor runs.
 */
async function startupChunks(entry: string, preloaded: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const queue = [entry, ...preloaded];
  for (let chunk = queue.pop(); chunk !== undefined; chunk = queue.pop()) {
    if (found.has(chunk)) continue;
    found.add(chunk);
    const code = await readFile(join(outDir, 'assets', chunk), 'utf8');
    for (const match of code.matchAll(/\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']\.\/([^"']+\.js)["']/g)) queue.push(match[1]!);
  }
  return found;
}

describe('editor build', () => {
  it('loads the layout solver in a chunk of its own, after the editor starts', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, errors } = await openEditor();
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/layout-solver-'))).toBe(true);
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/local-safety-'))).toBe(true);
    // The first chunk, the solver and, once the editor is idle, the local safety net; nothing else.
    expect(scripts.filter((path) => path.startsWith('/assets/'))).toHaveLength(3);

    // Elements can be pinned only once the solver has placed them.
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').click();
    await page.getByRole('button', { name: 'Position freely' }).click();
    await page.locator('.layout-section input[type="number"]').first().waitFor();
    expect(errors).toEqual([]);
    await page.context().close();
  });

  it('fetches the Site tab\'s panel when the tab opens', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, errors } = await openEditor();
    expect(scripts.some((path) => path.startsWith('/assets/SitePanel-'))).toBe(false);
    await page.getByRole('tab', { name: 'Site' }).click();
    await page.getByRole('textbox', { name: 'Site name' }).waitFor();
    expect(scripts.some((path) => path.startsWith('/assets/SitePanel-'))).toBe(true);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  it('fetches the earlier versions dialog and Recently deleted only when they are shown', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, errors } = await openEditor();
    const fetched = (name: string) => scripts.some((path) => path.startsWith(`/assets/${name}-`));
    await expect.poll(() => fetched('local-safety')).toBe(true);
    expect(fetched('LocalHistoryDialog')).toBe(false);
    expect(fetched('RecentlyDeleted')).toBe(false);
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('dialog', { name: 'Earlier versions of My site' }).getByText('No earlier versions yet.', { exact: false }).waitFor();
    expect(fetched('LocalHistoryDialog')).toBe(true);
    expect(fetched('RecentlyDeleted')).toBe(false);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Projects/ }).click();
    await page.locator('summary', { hasText: 'Recently deleted' }).waitFor();
    expect(fetched('RecentlyDeleted')).toBe(true);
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

  it('keeps what the editor loads at start under 445 KB, with three.js, the puzzle runtime, the scene panel, publishing, the motion code, the Timeline dock, the Site tab, the domains and members dialogs, the local safety net, the earlier versions, Recently deleted and the locked content dialog in chunks of their own', async (context) => {
    if (!browser) return context.skip();
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const entry = /<script type="module" crossorigin src="\/assets\/(index-[^"]+\.js)"/.exec(html)?.[1];
    expect(entry).toBeDefined();
    // The entry and every chunk loaded with it: those it imports statically, and any the page preloads. A chunk
    // split out of the entry but still loaded at start would otherwise pass while costing the same.
    const startup = await startupChunks(entry!, [...html.matchAll(/<link rel="modulepreload"[^>]* href="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]!));
    let size = 0;
    for (const chunk of startup) size += (await stat(join(outDir, 'assets', chunk))).size;
    console.info(`[editor.build.browser.test] startup chunks: ${size} B`);
    // 440 KB until the canvas learned to render locked blocks (about 1.5 KB); the puzzle runtime itself is not in it.
    expect(size).toBeLessThan(445_000);
    const chunks = await readdir(join(outDir, 'assets'));
    expect(chunks.some((name) => /^scene-3d-.*\.js$/.test(name))).toBe(true);
    expect(chunks.some((name) => /^ScenePanel-.*\.js$/.test(name))).toBe(true);
    expect(chunks.some((name) => /^PublishDialog-.*\.js$/.test(name))).toBe(true);
    const dock = chunks.find((name) => /^TimelineDock-.*\.js$/.test(name));
    expect(dock).toBeDefined();
    expect(startup.has(dock!)).toBe(false);
    const site = chunks.find((name) => /^SitePanel-.*\.js$/.test(name));
    expect(site).toBeDefined();
    expect(startup.has(site!)).toBe(false);
    const picker = chunks.find((name) => /^ImagePicker-.*\.js$/.test(name));
    expect(picker).toBeDefined();
    expect(startup.has(picker!)).toBe(false);
    for (const dialog of ['SiteDomainsDialog', 'SiteMembersDialog']) {
      const chunk = chunks.find((name) => name.startsWith(`${dialog}-`) && name.endsWith('.js'));
      expect(chunk, dialog).toBeDefined();
      expect(startup.has(chunk!), dialog).toBe(false);
    }
    for (const lazy of ['local-safety', 'LocalHistoryDialog', 'RecentlyDeleted', 'LockDialog']) {
      const chunk = chunks.find((name) => name.startsWith(`${lazy}-`) && name.endsWith('.js'));
      expect(chunk, lazy).toBeDefined();
      expect(startup.has(chunk!), lazy).toBe(false);
    }
    // Not loaded at start: three.js, the puzzle runtime's files (chess.js's licence is in them), the publishing engine (publishSite's errors name this code), the publish
    // dialog (its deploy buttons), the account side, and the motion code (the canvas renders still, with
    // renderPageStill: the Animation panel's chunk brings the rest).
    const motion = ['prefers-reduced-motion: no-preference', 'pb-in-view-ready'];
    for (const chunk of startup) {
      const code = await readFile(join(outDir, 'assets', chunk), 'utf8');
      // The Timeline dock and its model (its keyboard help, its sliders' words, its cue names) load with the dock.
      const timeline = ['timeline-help-keys', 'Stagger step of', 'Scrolling: page'];
      // The Site tab's panel loads when the tab opens.
      const site = ['Repeat the navigation', 'Make a custom header'];
      // The share metadata (renderer head.ts, which only publishing uses) and the image picker load when needed.
      const images = ['og:site_name', 'Images in this site'];
      // The account's sites, a site's domains and its members load with the account side and their dialogs.
      const domains = ['Create site', 'Check now', 'Waiting for the TXT record', 'make someone else owner first', 'Add member'];
      // The device's IndexedDB, earlier versions and Recently deleted load after start, or when shown.
      const safety = ['portfolio-builder-local', 'Earlier versions are not', 'could not be moved to Recently deleted', 'removed for good on'];
      // The lock dialog, its board and the key derivation load when a locked block is added or selected.
      const locks = ['pb-lock-solution', 'Moves alone are a gate', 'Start playing', 'deriveBits'];
      for (const absent of ['WebGLRenderer', 'Jeff Hlywa', 'missing-scene-runtime', 'Deploy preview', 'Make it live', 'X-PB-CSRF', ...motion, ...timeline, ...site, ...images, ...domains, ...safety, ...locks]) {
        expect(code).not.toContain(absent);
      }
    }
    // It is still built, in a chunk loaded later (shared by the Animation panel and publishing).
    const scripts = await Promise.all(chunks.filter((name) => name.endsWith('.js')).map((chunk) => readFile(join(outDir, 'assets', chunk), 'utf8')));
    expect(scripts.some((code) => code.includes('pb-in-view-ready'))).toBe(true);
  });

  it('keeps the 3D view\'s chunk within its budget, with the scene module as a .wasm file of its own', async (context) => {
    if (!browser) return context.skip();
    const chunks = await readdir(join(outDir, 'assets'));
    const sceneChunk = chunks.find((name) => /^scene-3d-.*\.js$/.test(name))!;
    const wasm = chunks.filter((name) => /^scene-interaction-.*\.wasm$/.test(name));
    expect(wasm).toHaveLength(1);
    const sizes = { scene3d: (await stat(join(outDir, 'assets', sceneChunk))).size, wasm: (await stat(join(outDir, 'assets', wasm[0]!))).size };
    // three.js, its glTF loader and the scene runtime's editor entry measured 654 KB; the module, 140 KB. When the
    // module was base64 inside the chunk, the chunk was 840 KB.
    expect(sizes.scene3d).toBeLessThan(720_000);
    expect(sizes.wasm).toBeLessThan(160_000);
    // No Wasm inside the chunk: "AGFzbQ" is base64 for the "\0asm" every module starts with.
    expect(await readFile(join(outDir, 'assets', sceneChunk), 'utf8')).not.toContain('AGFzbQ');
  });

  it('fetches three.js only when a scene\'s 3D view opens', async (context) => {
    if (!browser) return context.skip();
    const { page, scripts, fetched, errors } = await openEditor();
    await selectCube(page);
    await page.getByRole('button', { name: 'Open 3D view…' }).waitFor();
    expect(scripts.some((path) => path.startsWith('/assets/ScenePanel-'))).toBe(true);
    expect(scripts.some((path) => path.startsWith('/assets/scene-3d-'))).toBe(false);
    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    await expect.poll(() => scripts.some((path) => path.startsWith('/assets/scene-3d-'))).toBe(true);
    // The scene module comes as a .wasm file, typed so that the browser compiles it while it streams in.
    await expect.poll(() => fetched.find((file) => /^\/assets\/scene-interaction-.*\.wasm$/.test(file.path))?.type).toBe('application/wasm');
    await expect.poll(() => page.locator('.scene-stage').getAttribute('data-scene-camera'), { timeout: 20_000 }).not.toBeNull();
    expect(errors).toEqual([]);
    await page.context().close();
  });

  it('compiles the scene module from its bytes when the server does not type it application/wasm', async (context) => {
    if (!browser) return context.skip();
    const { page, fetched, errors } = await openEditor();
    const wasmFile = (await readdir(join(outDir, 'assets'))).find((name) => /^scene-interaction-.*\.wasm$/.test(name))!;
    const wasm = await readFile(join(outDir, 'assets', wasmFile));
    // A server without the type: streaming compilation would refuse the response, so the bytes are compiled instead.
    await page.route('**/assets/scene-interaction-*.wasm', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', body: wasm }));
    await selectCube(page);
    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    await expect.poll(() => fetched.find((file) => file.path === `/assets/${wasmFile}`)?.type).toBe('application/octet-stream');
    await expect.poll(() => page.locator('.scene-stage').getAttribute('data-scene-camera'), { timeout: 20_000 }).not.toBeNull();
    expect(errors).toEqual([]);
    await page.context().close();
  });
});
