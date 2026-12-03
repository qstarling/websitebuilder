/**
 * Editing 3D scenes in a real browser: uploading a model, the 3D view (loaded only when it opens), placing a hotspot
 * and setting the start view as single undo steps, typing a label, keybindings, the dialog's keyboard behaviour, and
 * publishing a scene with its runtime. Like editor.browser.test.ts it drives the dev server with Playwright's
 * Chromium, which draws WebGL in software here (--enable-unsafe-swiftshader), and needs it installed, or
 * SKIP_BROWSER=1 to skip. A route stands in for the asset server (`pb-assets serve`).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEmptyDocument, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { chromium, type Browser, type Page } from 'playwright';
import { throttle } from './test/browser-throttle';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ASSET_SERVER = 'http://127.0.0.1:8787';
/** The 2×2×2 cube the published-scene tests load, centred on the origin. */
const CUBE = readFileSync(fileURLToPath(new URL('../../../packages/scene-runtime/test/fixtures/cube.glb', import.meta.url)));
const CUBE_SHA = createHash('sha256').update(CUBE).digest('hex');
const CUBE_FILE = `cube.${CUBE_SHA.slice(0, 12)}.glb`;
const CUBE_ASSET: AssetRef = {
  id: `mdl-${CUBE_SHA.slice(0, 16)}`,
  type: 'model',
  url: `${ASSET_SERVER}/files/${CUBE_FILE}`,
  hash: `sha256:${CUBE_SHA}`,
  mimeType: 'model/gltf-binary',
  model: {
    file: CUBE_FILE, bytes: CUBE.length, sha256: CUBE_SHA, triangles: 12, vertices: 24, textures: 0,
    bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, extensions: [],
  },
  metadata: { originalName: 'cube.glb' },
};

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;
const skipBrowser = process.env.SKIP_BROWSER === '1';

beforeAll(async () => {
  try {
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  } catch (error) {
    launchError = error;
    if (skipBrowser) console.warn('\n[scene.browser.test] SKIPPED: Chromium could not be launched and SKIP_BROWSER=1 is set.\n');
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own: the browser test files run at once, each with a dev server, and servers
    // sharing one cache replace each other's optimized dependencies while pages are loading them.
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-scene-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** Uploads the asset server answered, in order: what the next POST gets back, once `held` (if any) resolves. */
let uploads: { status: number; body: unknown; held?: Promise<void> }[] = [];
/** What went wrong on the page (errors logged, uncaught, failed requests, reloads), for a failure's message. */
let trouble: string[] = [];

beforeEach(async (context) => {
  if (!browser) {
    if (skipBrowser) return context.skip();
    throw new Error(
      'Chromium could not be launched, so the scene editor browser tests cannot run. Install it with '
      + '`pnpm exec playwright install chromium`, or set SKIP_BROWSER=1 to skip them.\n'
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  uploads = [];
  trouble = [];
  page = await (await browser.newContext()).newPage();
  await throttle(page);
  page.on('console', (message) => { if (message.type() === 'error') trouble.push(`console: ${message.text()}`); });
  page.on('pageerror', (error) => trouble.push(`uncaught: ${error.message}`));
  page.on('requestfailed', (request) => trouble.push(`request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`));
  page.on('response', (response) => { if (response.status() >= 500) trouble.push(`HTTP ${response.status()}: ${response.url()}`); });
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) trouble.push(`navigated: ${frame.url()}`); });
  await page.route(`${ASSET_SERVER}/**`, async (route) => {
    const request = route.request();
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (request.method() === 'POST') {
      const next = uploads.shift() ?? { status: 500, body: { error: { code: 'internal', message: 'No upload expected.' } } };
      await next.held;
      await route.fulfill({ status: next.status, headers, contentType: 'application/json', body: JSON.stringify(next.body) });
    } else if (request.url().endsWith(`/files/${CUBE_FILE}`)) {
      await route.fulfill({ status: 200, headers, contentType: 'model/gltf-binary', body: CUBE });
    } else {
      await route.fulfill({ status: 404, headers, body: 'not found' });
    }
  });
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  await page?.context().close();
});

const canvas = () => page.frameLocator('iframe[title="Page canvas"]');
const dialog = () => page.getByRole('dialog', { name: /^3D view/ });
const hotspotItems = () => page.getByRole('list', { name: 'Hotspots' }).locator('li:not(.layout-note)');

/** A page with a 3D element showing the cube, with `hotspots`. */
function sceneDocument(hotspots: NonNullable<SiteDocument['scenes'][string]['hotspots']> = []): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.cube = {
    id: 'cube', type: 'model3d', parentId: 'home', order: 0,
    layout: [{ breakpoint: 'base', x: 40, y: 40, width: 400, height: 300 }],
    properties: { sceneId: 'cube-scene', label: 'Cube' },
  };
  doc.assets[CUBE_ASSET.id] = CUBE_ASSET;
  doc.scenes['cube-scene'] = { id: 'cube-scene', modelAssetId: CUBE_ASSET.id, camera: { type: 'perspective' }, hotspots };
  return doc;
}

/** Imports `doc` as a new project and selects its 3D element. */
async function openSceneDocument(doc = sceneDocument()) {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const importer = page.getByRole('dialog', { name: 'Import document' });
  await importer.locator('textarea').fill(JSON.stringify(doc));
  await importer.getByRole('button', { name: 'Import as new project' }).click();
  await canvas().locator('[data-node-id="cube"]').click();
  await page.locator('.scene-panel').waitFor();
}

/**
 * Opens the 3D view (with `open`; a click on its button by default) and waits for its first frame of the model;
 * failing, says what the page went through.
 */
async function openView(open = () => page.getByRole('button', { name: 'Open 3D view…' }).click()) {
  await open();
  try {
    await dialog().locator('.scene-stage[data-scene-camera]').waitFor({ timeout: 20_000 });
    await dialog().locator('.scene-dialog-toolbar button:not([disabled])', { hasText: 'Place hotspot' }).waitFor({ timeout: 5_000 });
    // The attribute says a frame with the model was sent to the GPU, not that the GPU has drawn it: in software WebGL
    // the GPU process compiles the model's shaders at the first draw, after three's render() has returned. Reading the
    // canvas waits for that, so a test's first reading of the picture does not carry it (on a busy machine, longer than
    // a one-second poll).
    await dialog().locator('canvas').evaluate(centreBrightness, undefined, { timeout: 20_000 });
  } catch (error) {
    const shown = await dialog().textContent().catch(() => '(no dialog)');
    throw new Error(`The 3D view did not show the model.\nDialog: ${shown}\nPage: ${trouble.join('\n') || '(nothing)'}\n${String(error)}`);
  }
}

/**
 * How bright the view is in its middle, 0 to 255, or -1 where nothing is drawn there. It copies the WebGL canvas into
 * a 2D one to read it, which waits until the GPU has finished the frames sent to it.
 */
function centreBrightness(source: HTMLCanvasElement): number {
  const copy = document.createElement('canvas');
  copy.width = source.width;
  copy.height = source.height;
  const context = copy.getContext('2d')!;
  context.drawImage(source, 0, 0);
  const [r, g, b, a] = context.getImageData(source.width / 2, source.height / 2, 1, 1).data;
  return a === 0 ? -1 : (r! + g! + b!) / 3;
}

/**
 * Reads the middle of the view until `accept` holds, for as long as an `expect.poll` waits (vitest.config.ts). Failing,
 * it says each reading and how long it took (and a reading still unanswered at the end), and the lights the view has
 * (`data-scene-lights`).
 */
async function expectBrightness(expected: string, accept: (brightness: number) => boolean) {
  const end = Date.now() + 10_000;
  const readings: string[] = [];
  do {
    const start = Date.now();
    const reading = dialog().locator('canvas').evaluate(centreBrightness);
    reading.catch(() => {});
    const timer = new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), end - start));
    const value = await Promise.race([reading, timer]).catch((error: unknown) => `error: ${String(error)}`);
    if (typeof value === 'number' && accept(value)) return;
    readings.push(value === 'pending' ? `none after ${Date.now() - start} ms` : `${String(value)} (${Date.now() - start} ms)`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  const lights = await dialog().locator('.scene-stage').getAttribute('data-scene-lights', { timeout: 1000 }).catch(() => '(not read)');
  const shown = readings.length > 5 ? ['…', ...readings.slice(-5)] : readings;
  throw new Error(`The middle of the view is not ${expected}.\n${readings.length} readings: ${shown.join(', ')}\nLights in the view: ${lights}`);
}

const startView = () => page.getByTestId('start-view').textContent();

/**
 * Waits until the view's last frame has the camera standing still (no `data-scene-moving`). Call it once a frame has
 * shown the move it waits out (the camera reads differently): before that frame, the view still says it is still.
 */
async function stopped() {
  await dialog().locator('.scene-stage:not([data-scene-moving])').waitFor({ timeout: 20_000 });
}

/**
 * Waits for the page's next two animation frames: the view draws in one asked for before this, and its markers move
 * with it. A slow GPU holds frames back, so this can take longer than any fixed wait.
 */
const nextFrames = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/**
 * Records each text the status line shows from now on, and returns a reader of them all, one per line. An edit's
 * message there gives way to "All changes saved" once the autosave lands, which on a slow machine can be before a
 * poll reads it, so a test looks for the message among everything shown rather than at what is shown now.
 */
async function recordStatus(): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const shown: string[] = [];
    (window as unknown as { statusShown: string[] }).statusShown = shown;
    const status = document.querySelector('.status')!;
    new MutationObserver(() => shown.push(status.textContent ?? '')).observe(status, { childList: true, characterData: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { statusShown: string[] }).statusShown.join('\n'));
}

/** Whether the top bar's Undo has nothing to undo (it is behind the dialog, so it is read, not clicked). */
const topUndoDisabled = () => page.evaluate(() => (document.querySelector('.top-actions [aria-label="Undo"]') as HTMLButtonElement).disabled);

describe('scene editor', () => {
  it('uploads a model to a new 3D element, and explains a model the pipeline refuses', async () => {
    await page.getByRole('button', { name: '+ 3D model' }).click();
    // The panel is a chunk of its own, which a cold dev server takes a while to serve.
    await page.locator('.scene-panel', { hasText: 'This 3D element shows no scene yet' }).waitFor();
    expect(await page.getByRole('button', { name: 'New scene' }).isVisible()).toBe(true);

    uploads.push({ status: 422, body: { error: { code: 'unsupported-extension', message: 'KHR_draco_mesh_compression is not supported.' } } });
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'chair.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('glTF') });
    await page.getByTestId('model-error').waitFor();
    expect(await page.getByTestId('model-error').textContent()).toContain('uses a glTF extension the asset pipeline does not accept');
    expect(await page.getByTestId('model-error').textContent()).toContain('KHR_draco_mesh_compression');

    uploads.push({ status: 201, body: CUBE_ASSET });
    const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url() === `${ASSET_SERVER}/v1/assets`);
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'cube.glb', mimeType: 'model/gltf-binary', buffer: CUBE });
    const request = await posted;
    expect(request.headers()['x-pb-upload']).toBe('1');
    expect(request.postDataBuffer()?.includes('filename="cube.glb"')).toBe(true);
    // Waits for the upload's answer and the edit it makes, however long a loaded machine takes.
    await page.getByTestId('scene-model').waitFor();
    expect(await page.getByTestId('scene-model').textContent()).toBe('cube.glb · 12 triangles · 0 textures');
    expect(await page.getByTestId('model-error').count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Open 3D view…' }).isEnabled()).toBe(true);
    // The canvas shows the element as the published page does without JavaScript: a figure with its label.
    expect(await canvas().locator('figure.pb-model3d').getAttribute('aria-label')).toBe('3D model');
  });

  it('loads three.js only when the 3D view opens', async () => {
    const scripts: string[] = [];
    page.on('request', (request) => { if (request.resourceType() === 'script') scripts.push(request.url()); });
    const threeLoaded = () => scripts.some((script) => /\/three\/|scene-runtime\/dist\/editor|scene-viewport/.test(script));
    await openSceneDocument();
    await page.getByRole('button', { name: 'Open 3D view…' }).waitFor();
    expect(threeLoaded()).toBe(false);
    await openView();
    expect(threeLoaded()).toBe(true);
  });

  it('places a hotspot with a click on the model, and one undo removes it', async () => {
    await openSceneDocument();
    await openView();
    await dialog().getByRole('button', { name: 'Place hotspot' }).click();
    const stage = (await dialog().locator('.scene-stage').boundingBox())!;
    // The fitted camera looks at the cube's centre, so the middle of the view is on the cube.
    await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
    await expect.poll(() => hotspotItems().count()).toBe(1);
    expect(await dialog().locator('.scene-marker').count()).toBe(1);
    // The hotspot is where the click hit the cube: its marker is drawn back at the middle of the view. It stays
    // hidden until the view's next frame has projected it, so wait for that before measuring it.
    await dialog().locator('.scene-marker').waitFor({ state: 'visible' });
    const marker = (await dialog().locator('.scene-marker').boundingBox())!;
    expect(Math.abs(marker.x + marker.width / 2 - (stage.x + stage.width / 2))).toBeLessThan(3);
    expect(Math.abs(marker.y + marker.height / 2 - (stage.y + stage.height / 2))).toBeLessThan(3);

    await dialog().locator('.scene-stage').focus();
    await page.keyboard.press('Control+z');
    await expect.poll(() => hotspotItems().count()).toBe(0);
    expect(await dialog().locator('.scene-marker').count()).toBe(0);
  });

  it('drags a hotspot over the model, committing once on release', async () => {
    await openSceneDocument(sceneDocument([{ id: 'front', position: [0, 0, 1], normal: [0, 0, 1], label: 'Front', type: 'info' }]));
    await openView();
    const marker = dialog().locator('.scene-marker');
    await marker.waitFor({ state: 'visible' });
    const centre = async () => {
      const box = (await marker.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const start = await centre();
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 5; step += 1) await page.mouse.move(start.x + step * 6, start.y + step * 4);
    // A draft while held: the marker follows, and nothing is committed yet.
    await expect.poll(async () => (await centre()).x - start.x).toBeGreaterThan(20);
    expect(await topUndoDisabled()).toBe(true);
    await page.mouse.up();
    await expect.poll(topUndoDisabled).toBe(false);
    await expect.poll(async () => (await centre()).x - start.x).toBeGreaterThan(20);
    await dialog().getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => Math.abs((await centre()).x - start.x)).toBeLessThan(2);
    // That was the only step: nothing is left to undo.
    expect(await topUndoDisabled()).toBe(true);
  });

  it('cancels a drag with Escape, committing nothing even when the pointer moves on', async () => {
    await openSceneDocument(sceneDocument([{ id: 'front', position: [0, 0, 1], normal: [0, 0, 1], label: 'Front', type: 'info' }]));
    await openView();
    const marker = dialog().locator('.scene-marker');
    await marker.waitFor({ state: 'visible' });
    const box = (await marker.boundingBox())!;
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 4; step += 1) await page.mouse.move(start.x + step * 6, start.y + step * 4);
    await page.keyboard.press('Escape');
    for (let step = 5; step <= 8; step += 1) await page.mouse.move(start.x + step * 6, start.y + step * 4);
    await page.mouse.up();
    // A drag Escape had not stopped would show in the view's next frame: wait for it, not for a fixed time.
    await nextFrames();
    expect(await topUndoDisabled()).toBe(true);
    const after = (await marker.boundingBox())!;
    expect(Math.abs(after.x - box.x)).toBeLessThan(2);
    // Escape cancelled the drag only: the dialog is still open.
    expect(await dialog().count()).toBe(1);
  });

  it('moves a hotspot from the keyboard alone: its position fields, and to the middle of the view', async () => {
    await openSceneDocument(sceneDocument([{ id: 'front', position: [0, 0, 1], normal: [0, 0, 1], label: 'Front', type: 'info' }]));
    const item = page.getByRole('button', { name: 'Front info', exact: true });
    await item.focus();
    await page.keyboard.press('Enter');
    const x = page.locator('input[name="hotspot-position-x"]');
    await x.focus();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('0.5');
    await page.keyboard.press('Tab');
    await expect.poll(() => x.inputValue()).toBe('0.5');
    await page.keyboard.press('Control+a');
    await page.keyboard.type('0.25');
    await page.keyboard.press('Tab');
    // Each axis is a step of its own.
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => page.locator('input[name="hotspot-position-y"]').inputValue()).toBe('0');
    expect(await x.inputValue()).toBe('0.5');

    // In the 3D view: turn the camera with the arrows, then move the hotspot to the middle of the view.
    await openView(async () => {
      await page.getByRole('button', { name: 'Open 3D view…' }).focus();
      await page.keyboard.press('Enter');
    });
    const move = dialog().getByRole('button', { name: 'Move “Front” to the middle of the view' });
    const camera = () => dialog().locator('.scene-stage').getAttribute('data-scene-camera');
    const before = await camera();
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight');
    await expect.poll(camera).not.toBe(before);
    // The hotspot goes to the middle of the view as it is when the key is pressed, so the camera must have stopped.
    await stopped();
    await move.focus();
    const shown = await recordStatus();
    await page.keyboard.press('Enter');
    await expect.poll(shown).toContain('Moved Front');
    const stage = (await dialog().locator('.scene-stage').boundingBox())!;
    await expect.poll(async () => {
      const marker = (await dialog().locator('.scene-marker').boundingBox())!;
      return Math.abs(marker.x + marker.width / 2 - (stage.x + stage.width / 2));
    }).toBeLessThan(3);
    await page.keyboard.press('Escape');
    expect(await x.inputValue()).not.toBe('0.5');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => x.inputValue()).toBe('0.5');
  });

  it('places a hotspot from the keyboard, on the model in the middle of the view', async () => {
    await openSceneDocument();
    await openView();
    await dialog().getByRole('button', { name: 'Place hotspot' }).click();
    await dialog().locator('.scene-stage').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => hotspotItems().count()).toBe(1);
    expect(await hotspotItems().first().textContent()).toContain('Hotspot 1');
  });

  it('types a hotspot label as one undo step', async () => {
    await openSceneDocument(sceneDocument([{ id: 'corner', position: [1, 1, 1], label: 'Corner', type: 'info' }]));
    await hotspotItems().first().getByRole('button', { name: 'Corner info', exact: true }).click();
    const label = page.locator('input[name="hotspot-label"]');
    await label.click();
    await label.press('End');
    await label.pressSequentially(' of the cube');
    await expect.poll(() => hotspotItems().first().textContent()).toContain('Corner of the cube');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => hotspotItems().first().textContent()).toContain('Corner');
    expect(await hotspotItems().first().textContent()).not.toContain('of the cube');
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
  });

  it('sets the start view from the view, as one undo step', async () => {
    await openSceneDocument();
    expect(await startView()).toContain('Starts fitted to the model');
    await openView();
    const stage = dialog().locator('.scene-stage');
    const before = await stage.getAttribute('data-scene-camera');
    await stage.focus();
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowLeft');
    await expect.poll(() => stage.getAttribute('data-scene-camera')).not.toBe(before);
    // Edits in one group within a second are one undo step. The page's clock is held still across both presses, so a
    // slow machine between them does not split them into two steps.
    await page.clock.setFixedTime(Date.now());
    await dialog().getByRole('button', { name: 'Set start view' }).click();
    await expect.poll(startView).toContain('Starts at');
    await dialog().getByRole('button', { name: 'Set start view' }).click();
    await dialog().getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(startView).toContain('Starts fitted to the model');

    // "Frame model" goes back to the fitted view.
    await dialog().getByRole('button', { name: 'Frame model' }).click();
    const camera = async () => (await stage.getAttribute('data-scene-camera'))!.split(' ').map(Number);
    const fitted = before!.split(' ').map(Number);
    // The camera glides there over many frames, as many as a slow GPU takes; failing, it says how far off it ended.
    await expect.poll(async () => Math.max(...(await camera()).map((value, i) => Math.abs(value - fitted[i]!)))).toBeLessThan(0.5);
  });

  it('lights the 3D view with the scene’s own lights', async () => {
    await openSceneDocument();
    await openView();
    expect(await dialog().locator('.scene-stage').getAttribute('data-scene-lights')).toBe('default');
    await expectBrightness('lit (over 40)', (brightness) => brightness > 40);
    await page.keyboard.press('Escape');

    await page.locator('input[name="lighting-own"]').check();
    await page.locator('input[name="lighting-sun"]').uncheck();
    const ambient = page.locator('input[name="lighting-ambient"]');
    await ambient.fill('0');
    await ambient.press('Enter');
    await expect.poll(() => page.getByRole('list', { name: 'Problems with this scene' }).textContent()).toContain('Lights: scene has no light');
    await openView();
    expect(await dialog().locator('.scene-stage').getAttribute('data-scene-lights')).toBe('own 0');
    await expectBrightness('black (0)', (brightness) => brightness === 0);

    // A bulb in front of the cube lights it again.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add point light' }).click();
    for (const [axis, value] of [['y', '0'], ['z', '3']] as const) {
      const input = page.locator(`input[name="light-1-position-${axis}"]`);
      await input.fill(value);
      await input.press('Enter');
    }
    await openView();
    expect(await dialog().locator('.scene-stage').getAttribute('data-scene-lights')).toBe('own 1');
    await expectBrightness('lit (over 20)', (brightness) => brightness > 20);
  });

  it('gives a navigation hotspot the 3D view’s camera as its view', async () => {
    const view = { azimuth: 0, polar: 90, distance: 5, target: [0, 0, 0] as [number, number, number] };
    await openSceneDocument(sceneDocument([{ id: 'look', position: [0, 0, 1], label: 'Look', type: 'navigation', view }]));
    await openView();
    expect(await dialog().getByRole('button', { name: /^Use this view/ }).count()).toBe(0);
    await dialog().locator('.scene-marker').click();
    const use = dialog().getByRole('button', { name: 'Use this view for “Look”' });
    await use.waitFor();
    expect(await topUndoDisabled()).toBe(true);
    const shown = await recordStatus();
    await use.click();
    await expect.poll(shown).toContain('Look now turns the camera to this view');
    expect(await topUndoDisabled()).toBe(false);
    await dialog().getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(topUndoDisabled).toBe(true);
  });

  it('closes the 3D view when an undo removes its scene, and the editor keeps its shortcuts', async () => {
    const doc = sceneDocument();
    doc.scenes = {};
    doc.nodes.cube!.properties = { label: 'Cube' };
    await openSceneDocument(doc);
    uploads.push({ status: 201, body: CUBE_ASSET });
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'cube.glb', mimeType: 'model/gltf-binary', buffer: CUBE });
    await openView();
    await dialog().locator('.scene-stage').focus();
    await page.keyboard.press('Control+z');
    await expect.poll(() => dialog().count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement !== document.body && document.activeElement?.closest('.scene-panel') !== null)).toBe(true);
    // The editor's own redo works again, and brings back the scene without reopening the view.
    await page.keyboard.press('Control+Shift+z');
    await page.getByTestId('scene-model').waitFor();
    expect(await dialog().count()).toBe(0);
  });

  it('keeps the model commands off when the model does not load', async () => {
    const doc = sceneDocument();
    doc.assets[CUBE_ASSET.id] = { ...CUBE_ASSET, url: `${ASSET_SERVER}/files/missing.0123456789ab.glb` };
    await openSceneDocument(doc);
    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    // After three.js and the model's request, both of which can be slow on a cold dev server.
    await dialog().getByRole('alert').filter({ hasText: 'could not be loaded' }).waitFor({ timeout: 20_000 });
    for (const name of ['Place hotspot', 'Set start view', 'Frame model', 'Go to start view', 'Capture poster']) {
      expect(await dialog().getByRole('button', { name }).isDisabled()).toBe(true);
    }
  });

  it('says so when WebGL is not available, and still closes', async () => {
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        return type.startsWith('webgl') ? null : (original as (...args: unknown[]) => unknown).call(this, type, ...rest);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    await openSceneDocument();
    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    await dialog().getByRole('alert').filter({ hasText: 'WebGL is not available' }).waitFor({ timeout: 20_000 });
    expect(await dialog().getByRole('button', { name: 'Place hotspot' }).isDisabled()).toBe(true);
    await page.keyboard.press('Escape');
    await expect.poll(() => dialog().count()).toBe(0);
  });

  it('frees the WebGL context and stops drawing each time the 3D view closes', async () => {
    await page.addInitScript(() => {
      const counts = { made: 0, lost: 0 };
      (window as unknown as { glCounts: typeof counts }).glCounts = counts;
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        const context = (original as (...args: unknown[]) => unknown).call(this, type, ...rest) as WebGL2RenderingContext | null;
        if (context && type.startsWith('webgl') && !(context as unknown as { counted?: boolean }).counted) {
          (context as unknown as { counted: boolean }).counted = true;
          counts.made += 1;
          const lose = context.getExtension('WEBGL_lose_context');
          if (lose) {
            const loseContext = lose.loseContext.bind(lose);
            lose.loseContext = () => { counts.lost += 1; loseContext(); };
          }
        }
        return context;
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    await openSceneDocument();
    for (let i = 0; i < 10; i += 1) {
      await openView();
      await page.keyboard.press('Escape');
      await expect.poll(() => dialog().count()).toBe(0);
    }
    expect(await page.evaluate(() => (window as unknown as { glCounts: unknown }).glCounts)).toEqual({ made: 10, lost: 10 });
    expect(await page.locator('canvas.scene-viewport-canvas').count()).toBe(0);
    // Nothing is drawn after the view closed: no animation frame is asked for.
    const frames = await page.evaluate(async () => {
      let asked = 0;
      const original = window.requestAnimationFrame;
      window.requestAnimationFrame = (callback) => { asked += 1; return original(callback); };
      await new Promise((resolve) => setTimeout(resolve, 1000));
      window.requestAnimationFrame = original;
      return asked;
    });
    expect(frames).toBe(0);
  }, 120_000); // Ten views, each waiting for the GPU's first frame: on a slow CI runner, seconds each.

  it('captures the view as the poster', async () => {
    await openSceneDocument();
    await openView();
    const poster = { id: 'img-00000000000000aa', type: 'image', url: `${ASSET_SERVER}/files/poster.png`, metadata: { originalName: 'cube-scene-poster.png' } };
    // The upload is held open, so the test sees the dialog while it is in flight.
    let release = () => {};
    uploads.push({ status: 201, body: poster, held: new Promise<void>((resolve) => (release = resolve)) });
    const posted = page.waitForRequest((request) => request.method() === 'POST');
    await dialog().getByRole('button', { name: 'Capture poster' }).click();
    const body = (await posted).postDataBuffer()!;
    // While it uploads the button says so and refuses a second press, but keeps focus: a disabled button would drop
    // it to the page, where Escape clears the editor's selection instead of closing this dialog.
    const uploading = dialog().getByRole('button', { name: 'Uploading poster…' });
    expect(await uploading.getAttribute('aria-disabled')).toBe('true');
    expect(await page.evaluate(() => document.activeElement?.closest('dialog[open]') !== null)).toBe(true);
    release();
    expect(body.includes('filename="cube-scene-poster.png"')).toBe(true);
    expect(body.includes('Content-Type: image/png')).toBe(true);
    // A PNG's signature, then a picture that is not empty.
    const start = body.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(start).toBeGreaterThan(0);
    expect(body.length - start).toBeGreaterThan(2000);
    await page.keyboard.press('Escape');
    await page.getByTestId('scene-poster').waitFor();
    expect(await page.getByTestId('scene-poster').textContent()).toBe('cube-scene-poster.png');
  });

  it('forgets the start view and limits for a new model, and keeps the lens', async () => {
    const doc = sceneDocument();
    doc.scenes['cube-scene']!.camera = {
      type: 'orthographic', fov: 30, position: [3, 2, 1], target: [0, 0, 0],
      limits: { minDistance: 1, maxDistance: 9, minPolar: 10, maxPolar: 120, pan: false, zoom: true },
    };
    await openSceneDocument(doc);
    expect(await startView()).toContain('Starts at');
    expect(await page.locator('input[name="limits-on"]').isChecked()).toBe(true);
    uploads.push({ status: 201, body: { ...CUBE_ASSET, id: 'mdl-another000000000', metadata: { originalName: 'other.glb' } } });
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'other.glb', mimeType: 'model/gltf-binary', buffer: CUBE });
    await page.getByTestId('scene-model').filter({ hasText: 'other.glb' }).waitFor();
    expect(await startView()).toContain('Starts fitted to the model');
    expect(await page.locator('input[name="limits-on"]').isChecked()).toBe(false);
    expect(await page.locator('select[name="camera-type"]').inputValue()).toBe('orthographic');
    expect(await page.locator('input[name="camera-fov"]').inputValue()).toBe('30');
  });

  it('refuses a reserved key, and binds an allowed one', async () => {
    await openSceneDocument();
    const key = page.locator('input[name="scene-key"]');
    const error = page.locator('.scene-keys .field-error');
    await key.focus();
    await page.keyboard.press('Space');
    await expect.poll(() => error.textContent()).toContain('Space is reserved');
    await page.keyboard.press('Control+k');
    await expect.poll(() => error.textContent()).toContain('reserved for the browser');
    expect(await page.getByRole('button', { name: 'Add key' }).isDisabled()).toBe(true);

    await page.keyboard.press('r');
    expect(await error.count()).toBe(0);
    await page.getByRole('button', { name: 'Add key' }).click();
    await expect.poll(() => page.locator('.scene-key-table kbd').allTextContents()).toEqual(['R']);
    await key.focus();
    await page.keyboard.press('r');
    await expect.poll(() => error.textContent()).toContain('R is already bound');
  });

  it('keeps focus in the 3D view while it is open, and Escape closes it', async () => {
    await openSceneDocument();
    const opener = page.getByRole('button', { name: 'Open 3D view…' });
    await openView();
    const inDialog = () => page.evaluate(() => document.activeElement?.closest('dialog') !== null);
    expect(await inDialog()).toBe(true);
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      expect(await inDialog()).toBe(true);
    }
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Shift+Tab');
      expect(await inDialog()).toBe(true);
    }
    // The editor behind it is inert.
    expect(await page.getByRole('button', { name: 'Publish', exact: true }).isVisible()).toBe(true);
    // In place mode, Escape leaves place mode first.
    await dialog().getByRole('button', { name: 'Place hotspot' }).click();
    await page.keyboard.press('Escape');
    expect(await dialog().getByRole('button', { name: 'Place hotspot' }).getAttribute('aria-pressed')).toBe('false');
    await page.keyboard.press('Escape');
    await expect.poll(() => dialog().count()).toBe(0);
    expect(await opener.evaluate((el) => el === document.activeElement)).toBe(true);
    // The selection is kept: Escape closed the dialog, not the editor's selection.
    expect(await page.locator('.scene-panel').count()).toBe(1);
  });

  it('publishes a scene with the runtime files and the model', async () => {
    await openSceneDocument(sceneDocument([{ id: 'top', position: [0, 1, 0], label: 'Top', type: 'info', description: 'The lid' }]));
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const files = page.getByTestId('publish-files').locator('li');
    // Publishing first fetches its engine and the scene runtime's files, large modules for a cold dev server.
    await files.filter({ hasText: 'assets/ (1 files from the asset server)' }).waitFor({ timeout: 20_000 });
    const listed = await files.allTextContents();
    expect(listed.some((file) => /^assets\/scene-boot\.[0-9a-f]{12}\.js$/.test(file))).toBe(true);
    expect(listed.some((file) => /^assets\/scene-viewer\.[0-9a-f]{12}\.js$/.test(file))).toBe(true);
    expect(listed.some((file) => /^assets\/scene-interaction\.[0-9a-f]{12}\.wasm$/.test(file))).toBe(true);

    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download site.zip' }).click();
    const zip = await (await downloaded).createReadStream().then(async (stream) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    });
    expect(zip.includes(`site/assets/${CUBE_FILE}`)).toBe(true);
    expect(zip.includes(CUBE)).toBe(true);
    expect(/site\/assets\/scene-boot\.[0-9a-f]{12}\.js/.test(zip.toString('latin1'))).toBe(true);
    for (const pattern of [/site\/assets\/scene-viewer\.[0-9a-f]{12}\.js/, /site\/assets\/scene-interaction\.[0-9a-f]{12}\.wasm/]) {
      expect(pattern.test(zip.toString('latin1'))).toBe(true);
    }
  });
});
