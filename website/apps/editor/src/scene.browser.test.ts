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
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** Uploads the asset server answered, in order: what the next POST gets back. */
let uploads: { status: number; body: unknown }[] = [];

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
  page = await (await browser.newContext()).newPage();
  await page.route(`${ASSET_SERVER}/**`, async (route) => {
    const request = route.request();
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (request.method() === 'POST') {
      const next = uploads.shift() ?? { status: 500, body: { error: { code: 'internal', message: 'No upload expected.' } } };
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

/** Opens the 3D view and waits for its first frame of the model. */
async function openView() {
  await page.getByRole('button', { name: 'Open 3D view…' }).click();
  await dialog().waitFor();
  await expect.poll(() => dialog().locator('.scene-stage').getAttribute('data-scene-camera'), { timeout: 20_000 }).not.toBeNull();
  await expect.poll(() => dialog().getByRole('button', { name: 'Place hotspot' }).isEnabled()).toBe(true);
}

const startView = () => page.getByTestId('start-view').textContent();
/** Whether the top bar's Undo has nothing to undo (it is behind the dialog, so it is read, not clicked). */
const topUndoDisabled = () => page.evaluate(() => (document.querySelector('.top-actions [aria-label="Undo"]') as HTMLButtonElement).disabled);

describe('scene editor', () => {
  it('uploads a model to a new 3D element, and explains a model the pipeline refuses', async () => {
    await page.getByRole('button', { name: '+ 3D model' }).click();
    await expect.poll(() => page.locator('.scene-panel').textContent()).toContain('This 3D element shows no scene yet');
    expect(await page.getByRole('button', { name: 'New scene' }).isVisible()).toBe(true);

    uploads.push({ status: 422, body: { error: { code: 'unsupported-extension', message: 'KHR_draco_mesh_compression is not supported.' } } });
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'chair.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('glTF') });
    await expect.poll(() => page.getByTestId('model-error').textContent()).toContain('uses a glTF extension the pipeline does not accept');
    expect(await page.getByTestId('model-error').textContent()).toContain('KHR_draco_mesh_compression');

    uploads.push({ status: 201, body: CUBE_ASSET });
    const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url() === `${ASSET_SERVER}/v1/assets`);
    await page.locator('input[name="model-file"]').setInputFiles({ name: 'cube.glb', mimeType: 'model/gltf-binary', buffer: CUBE });
    const request = await posted;
    expect(request.headers()['x-pb-upload']).toBe('1');
    expect(request.postDataBuffer()?.includes('filename="cube.glb"')).toBe(true);
    await expect.poll(() => page.getByTestId('scene-model').textContent()).toBe('cube.glb · 12 triangles · 0 textures');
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
    // The hotspot is where the click hit the cube: its marker is drawn back at the middle of the view.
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
    await dialog().getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => Math.abs((await centre()).x - start.x)).toBeLessThan(2);
    // That was the only step: nothing is left to undo.
    expect(await topUndoDisabled()).toBe(true);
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
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => hotspotItems().first().textContent()).toContain('Corner');
    expect(await hotspotItems().first().textContent()).not.toContain('of the cube');
    expect(await page.getByRole('button', { name: 'Undo' }).isDisabled()).toBe(true);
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
    await dialog().getByRole('button', { name: 'Set start view' }).click();
    await expect.poll(startView).toContain('Starts at');
    // Setting it again straight away is the same step.
    await dialog().getByRole('button', { name: 'Set start view' }).click();
    await dialog().getByRole('button', { name: 'Undo' }).click();
    await expect.poll(startView).toContain('Starts fitted to the model');

    // "Frame model" goes back to the fitted view.
    await dialog().getByRole('button', { name: 'Frame model' }).click();
    const camera = async () => (await stage.getAttribute('data-scene-camera'))!.split(' ').map(Number);
    const fitted = before!.split(' ').map(Number);
    await expect.poll(async () => (await camera()).every((value, i) => Math.abs(value - fitted[i]!) < 0.5), { timeout: 5000 }).toBe(true);
  });

  it('lights the 3D view with the scene’s own lights', async () => {
    /** How bright the model is in the middle of the view, 0 to 255. */
    const brightness = () => dialog().locator('canvas').evaluate((source: HTMLCanvasElement) => {
      const copy = document.createElement('canvas');
      copy.width = source.width;
      copy.height = source.height;
      const context = copy.getContext('2d')!;
      context.drawImage(source, 0, 0);
      const [r, g, b, a] = context.getImageData(source.width / 2, source.height / 2, 1, 1).data;
      return a === 0 ? -1 : (r! + g! + b!) / 3;
    });
    await openSceneDocument();
    await openView();
    await expect.poll(brightness).toBeGreaterThan(40);
    await page.keyboard.press('Escape');

    await page.locator('input[name="lighting-own"]').check();
    await page.locator('input[name="lighting-sun"]').uncheck();
    const ambient = page.locator('input[name="lighting-ambient"]');
    await ambient.fill('0');
    await ambient.press('Enter');
    await expect.poll(() => page.getByRole('list', { name: 'Problems with this scene' }).textContent()).toContain('Lights: scene has no light');
    await openView();
    await expect.poll(brightness).toBe(0);

    // A bulb in front of the cube lights it again.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add point light' }).click();
    for (const [axis, value] of [['y', '0'], ['z', '3']] as const) {
      const input = page.locator(`input[name="light-1-position-${axis}"]`);
      await input.fill(value);
      await input.press('Enter');
    }
    await openView();
    await expect.poll(brightness).toBeGreaterThan(20);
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
    await use.click();
    await expect.poll(() => page.locator('.status').textContent()).toContain('Look now turns the camera to this view');
    expect(await topUndoDisabled()).toBe(false);
    await dialog().getByRole('button', { name: 'Undo' }).click();
    await expect.poll(topUndoDisabled).toBe(true);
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
    await expect.poll(() => files.allTextContents()).toContain('assets/ (1 files from the asset server)');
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
