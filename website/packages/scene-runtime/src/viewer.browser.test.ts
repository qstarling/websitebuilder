/**
 * Published pages with 3D scenes in a real browser: the site is published with the real runtime, served over HTTP
 * under a Content Security Policy (and once by pb-host, with the policies the publisher writes), and driven with Playwright's Chromium, which draws WebGL2 in software
 * (SwiftShader). Needs Chromium (`pnpm exec playwright install chromium`); without it every test fails, saying how
 * to install it, unless SKIP_BROWSER=1 is set.
 *
 * PB_BROWSER=firefox or PB_BROWSER=webkit runs the same tests on that engine, as CI's browser matrix does. Whether
 * a headless engine can draw WebGL2 depends on the machine (a software renderer it finds or not), so the tests that
 * need a live scene first ask the browser for a WebGL2 context: where there is none they are skipped, with a
 * notice, and the fallbacks (no WebGL2, the strict CSP, no JavaScript) still run. On Chromium, which brings
 * SwiftShader, a missing WebGL2 fails instead.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyDocument, type Scene3D, type SiteDocument } from '@portfolio-blog/document';
import { HostStore, createHost, type Host } from '@portfolio-blog/host';
import { publishSite } from '@portfolio-blog/publisher';
import { chromium, firefox, webkit, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cubeGlb } from '../test/fixtures/cube.js';
import { sceneRuntimeFiles } from './files.js';

// The policies the README documents: only scripts are restricted, as the published pages keep their CSS inline.
const WASM_CSP = "script-src 'self' 'wasm-unsafe-eval'";
const STRICT_CSP = "script-src 'self'";

const skipBrowser = process.env.SKIP_BROWSER === '1';
const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;
let browser: Browser | undefined;
/** Whether this engine, headless on this machine, gives a page a WebGL2 context. */
let webgl2 = false;
let launchError: unknown;
let server: Server;
let origin = '';
/** What the server answers: path to body and type. The CSP is chosen per request with `?csp=strict` on the page. */
const site = new Map<string, { body: string | Uint8Array; type: string }>();

/** The cube: an info hotspot on its front face and a link on its top, a navigation and a button. */
function scene(id: string, overrides: Partial<Scene3D> = {}): Scene3D {
  return {
    id,
    modelAssetId: 'cube',
    camera: { type: 'perspective', fov: 45, position: [0, 1, 6], limits: { minDistance: 2, maxDistance: 20, minPolar: 5, maxPolar: 175, pan: true, zoom: true } },
    controls: { autoRotate: false, autoRotateSpeed: 0, damping: 0.2, load: 'visible' },
    hotspots: [
      { id: 'about', type: 'link', label: 'About the cube', url: '/about', position: [0, 1, 0], normal: [0, 1, 0] },
      { id: 'front', type: 'info', label: 'Front face', description: 'It is blue.', position: [0, 0, 1], normal: [0, 0, 1] },
      { id: 'side', type: 'navigation', label: 'Look at the side', position: [1, 0, 0], normal: [1, 0, 0], view: { azimuth: 90, polar: 90, distance: 5, target: [0, 0, 0] } },
      { id: 'ping', type: 'button', label: 'Ping', position: [-1, 0, 0], normal: [-1, 0, 0], action: { type: 'dispatch', name: 'cube-ping' } },
    ],
    ...overrides,
  };
}

/** A document whose home page has a tall spacer, then one model3d node per scene, each 300px tall. */
function siteDoc(scenes: Scene3D[], model = '/models/cube.glb'): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages = { home: { id: 'home', route: '/', title: 'Scenes' }, about: { id: 'about', route: '/about', title: 'About' } };
  doc.assets = { cube: { id: 'cube', type: 'model', url: model }, broken: { id: 'broken', type: 'model', url: '/models/broken.glb' } };
  doc.nodes = {
    spacer: { id: 'spacer', type: 'container', parentId: 'home', order: 0, style: { height: 1500 } },
  };
  scenes.forEach((s, index) => {
    doc.scenes[s.id] = s;
    doc.nodes[`m-${s.id}`] = {
      id: `m-${s.id}`, type: 'model3d', parentId: 'home', order: index + 1,
      properties: { sceneId: s.id, label: `Cube ${s.id}` }, style: { height: 300, width: 400 },
    };
  });
  return doc;
}

/** Publishes `doc` with the real runtime and serves it. */
function serve(doc: SiteDocument): void {
  const result = publishSite(doc, { sceneRuntime: sceneRuntimeFiles() });
  if (!result.ok) throw new Error(result.errors.map((error) => error.message).join('\n'));
  site.clear();
  // Pages at their routes, as a host serves them: `about/index.html` at /about.
  for (const file of result.files) site.set(`/${file.path.replace(/\/?index\.html$/, '')}`, { body: file.content, type: file.contentType });
  site.set('/models/cube.glb', { body: cubeGlb(), type: 'model/gltf-binary' });
  site.set('/models/broken.glb', { body: new TextEncoder().encode('glTF but not really'), type: 'model/gltf-binary' });
}

beforeAll(async () => {
  try {
    if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
    browser = engine === 'chromium'
      ? await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] })
      : await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (skipBrowser) console.warn(`\n[viewer.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
    return;
  }
  const probe = await browser.newPage();
  webgl2 = await probe.evaluate(() => document.createElement('canvas').getContext('webgl2') !== null);
  await probe.close();
  if (!webgl2) {
    if (engine === 'chromium') throw new Error('Chromium gave no WebGL2 context, though it brings SwiftShader.');
    console.warn(`\n[viewer.browser.test] ${engine} has no WebGL2 here: the tests of live scenes are skipped; the fallbacks run.\n`);
  }
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const file = site.get(url.pathname);
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    const strict = (request.headers.referer ?? request.url ?? '').includes('csp=strict');
    response.writeHead(200, {
      'content-type': file.type,
      'content-length': String(typeof file.body === 'string' ? Buffer.byteLength(file.body) : file.body.length),
      'content-security-policy': strict ? STRICT_CSP : WASM_CSP,
    });
    response.end(file.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
    `${engine} could not be launched, so the published-scene tests cannot run. Install it with `
    + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
    + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
  );
});

/** A test that needs a live scene, so WebGL2: skipped on an engine that has none here (see the top of the file). */
function itLive(name: string, test: () => Promise<void>): void {
  it(name, async (context) => {
    if (!webgl2) return context.skip();
    await test();
  });
}

interface Opened {
  page: Page;
  /** Uncaught exceptions and console errors together. */
  errors: string[];
  /** Uncaught exceptions alone. */
  uncaught: string[];
  warnings: string[];
}

/**
 * The notice a browser raises when a ResizeObserver callback resizes what it observes: the spec
 * delivers the rest next frame, so it is not a failure (WebKit reports it as an uncaught error).
 */
const RESIZE_LOOP = /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)\.?$/;

/** Opens the home page in a fresh context, collecting uncaught errors and console warnings. */
async function open(options: BrowserContextOptions = {}, query = ''): Promise<Opened> {
  const context = await browser!.newContext({ viewport: { width: 800, height: 600 }, ...options });
  const page = await context.newPage();
  const errors: string[] = [];
  const uncaught: string[] = [];
  const warnings: string[] = [];
  page.on('pageerror', (error) => {
    if (RESIZE_LOOP.test(error.message)) return;
    errors.push(error.message);
    uncaught.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    if (message.type() === 'warning') warnings.push(message.text());
  });
  await page.goto(`${origin}/${query}`);
  return { page, errors, uncaught, warnings };
}

const figure = (page: Page, id = 'a') => page.locator(`[data-pb-scene="${id}"]`);
const camera = (page: Page, id = 'a') => figure(page, id).getAttribute('data-pb-camera');
const status = (page: Page, id = 'a') => figure(page, id).getAttribute('data-pb-scene-status');

/**
 * Holds ArrowLeft on the focused stage until the camera no longer reads `before`, then lets go. A held key turns the
 * camera in the frames drawn while it is down, and a slow GPU may draw none in a fixed hold (250 ms was).
 */
async function holdUntilTurned(page: Page, before: string | null) {
  await page.keyboard.down('ArrowLeft');
  try {
    await expect.poll(() => camera(page)).not.toBe(before);
  } finally {
    await page.keyboard.up('ArrowLeft');
  }
}

/**
 * Scrolls the scene into view and waits until it is live and has drawn its first frame. The status turns `ready`
 * before that frame, and the camera attribute only appears with it, so a test that samples the camera any earlier
 * reads null on a slow machine.
 */
async function ready(page: Page, id = 'a'): Promise<void> {
  await figure(page, id).scrollIntoViewIfNeeded();
  await expect.poll(() => status(page, id), { timeout: 20_000 }).toBe('ready');
  await expect.poll(() => camera(page, id), { timeout: 20_000 }).not.toBeNull();
}

describe('published 3D scenes', () => {
  itLive('shows the poster first, and the canvas once the scene scrolls near', async () => {
    serve(siteDoc([scene('a')]));
    const { page, errors } = await open();
    await page.waitForTimeout(300);
    expect(await figure(page).locator('canvas').count()).toBe(0);
    expect(await status(page)).toBeNull();
    await ready(page);
    expect(await figure(page).locator('canvas.pb-scene-canvas[aria-hidden="true"]').count()).toBe(1);
    const stage = figure(page).locator('.pb-scene-stage');
    expect(await stage.getAttribute('aria-roledescription')).toBe('3D viewer');
    expect(await stage.getAttribute('tabindex')).toBe('0');
    expect(await page.locator(`#${await stage.getAttribute('aria-describedby')}`).textContent()).toContain('arrow keys');
    // The button hotspots, hidden without JavaScript, are now shown.
    expect(await figure(page).locator('[data-pb-hotspot-id="ping"]').isVisible()).toBe(true);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  itLive('moves the camera with the arrow keys while the stage has focus', async () => {
    serve(siteDoc([scene('a')]));
    const { page, errors } = await open();
    await ready(page);
    const stage = figure(page).locator('.pb-scene-stage');
    await stage.focus();
    expect(await stage.getAttribute('role')).toBe('application');
    const before = await camera(page);
    await holdUntilTurned(page, before);
    const [azimuthBefore] = before!.split(' ').map(Number);
    await page.waitForTimeout(1500);
    const [azimuthAfter] = (await camera(page))!.split(' ').map(Number);
    expect(azimuthAfter).toBeLessThan(azimuthBefore!);
    // A page scroll key does nothing to the page while the stage handles it.
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  itLive('tabs from the stage through the hotspots in order, framing each, and Escape goes back', async () => {
    serve(siteDoc([scene('a')]));
    const { page } = await open();
    await ready(page);
    await figure(page).locator('.pb-scene-stage').focus();
    const before = await camera(page);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('About the cube');
    await expect.poll(() => camera(page)).not.toBe(before);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Front face');
    // Opening the info panel, then Escape closes it and leaves focus on its summary.
    await page.keyboard.press('Enter');
    expect(await figure(page).locator('details').getAttribute('open')).toBe('');
    await page.keyboard.press('Escape');
    expect(await figure(page).locator('details').getAttribute('open')).toBeNull();
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Front face');
    // Escape on a hotspot goes back to the stage.
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => document.activeElement?.classList.contains('pb-scene-stage'))).toBe(true);
    // Shift+Tab from the stage leaves the scene: no trap.
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.activeElement?.closest('[data-pb-scene]'))).toBeNull();
    await page.context().close();
  });

  itLive('follows a link hotspot with Enter, and dispatches a button action as an event', async () => {
    serve(siteDoc([scene('a')]));
    const { page } = await open();
    await ready(page);
    await page.evaluate(() => {
      document.addEventListener('pb-scene-action', (event) => {
        (window as unknown as { actions: unknown[] }).actions = [(event as CustomEvent).detail];
      });
    });
    await figure(page).locator('[data-pb-hotspot-id="ping"] button').click();
    expect(await page.evaluate(() => (window as unknown as { actions?: unknown[] }).actions)).toEqual([
      { sceneId: 'a', hotspotId: 'ping', name: 'cube-ping' },
    ]);
    await figure(page).locator('[data-pb-hotspot-id="about"] a').focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(`${origin}/about`);
    await page.context().close();
  });

  itLive('turns by itself, with a pause button, unless the visitor asks for reduced motion', async () => {
    const turning = { controls: { autoRotate: true, autoRotateSpeed: 60, damping: 0.2, load: 'visible' as const } };
    serve(siteDoc([scene('a', turning)]));
    const moving = await open();
    await ready(moving.page);
    const first = await camera(moving.page);
    await expect.poll(() => camera(moving.page)).not.toBe(first);
    const pause = figure(moving.page).locator('.pb-scene-pause');
    expect(await pause.textContent()).toBe('Pause rotation');
    await pause.click();
    expect(await pause.getAttribute('aria-pressed')).toBe('true');
    await moving.page.context().close();

    const still = await open({ reducedMotion: 'reduce' });
    await ready(still.page);
    const at = await camera(still.page);
    await still.page.waitForTimeout(800);
    expect(await camera(still.page)).toBe(at);
    expect(await figure(still.page).locator('.pb-scene-pause').count()).toBe(0);
    await still.page.context().close();
  });

  itLive('shows the static list while the context is lost, and comes back live when it is restored', async () => {
    serve(siteDoc([scene('a')]));
    const { page, errors } = await open();
    await ready(page);
    const lose = (method: 'loseContext' | 'restoreContext') => page.evaluate((call) => {
      const holder = window as unknown as { lose?: WEBGL_lose_context };
      const canvas = document.querySelector<HTMLCanvasElement>('[data-pb-scene="a"] canvas')!;
      const extension = (holder.lose ??= canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!);
      extension[call]();
    }, method);
    await lose('loseContext');
    await expect.poll(() => status(page)).toBe('lost');
    const classes = await figure(page).getAttribute('class');
    expect(classes).not.toContain('pb-scene-live');
    expect(classes).not.toContain('pb-scene-ready');
    expect(await figure(page).locator('[data-pb-hotspot-id="about"]').evaluate((el) => getComputedStyle(el).position)).toBe('static');
    expect(await figure(page).locator('[data-pb-hotspot-id="ping"]').isHidden()).toBe(true);

    // Scrolled away and back while lost: not loaded a second time.
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(200);
    await figure(page).scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    expect(await status(page)).toBe('lost');
    expect(await figure(page).locator('canvas').count()).toBe(1);

    await lose('restoreContext');
    await expect.poll(() => status(page)).toBe('ready');
    expect(await figure(page).locator('canvas').count()).toBe(1);
    expect(await figure(page).locator('.pb-scene-help').count()).toBe(1);
    const stage = figure(page).locator('.pb-scene-stage');
    await stage.focus();
    const before = await camera(page);
    await holdUntilTurned(page, before);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  itLive('zooms as far for a wheel that scrolls in lines as for one in pixels', async () => {
    serve(siteDoc([scene('a', { controls: { autoRotate: false, autoRotateSpeed: 0, damping: 0, load: 'visible' } })]));
    const { page } = await open();
    await ready(page);
    await figure(page).locator('.pb-scene-stage').focus();
    const distance = async () => Number((await camera(page))!.split(' ')[2]);
    const wheel = (deltaY: number, deltaMode: number) => figure(page).locator('.pb-scene-stage').evaluate((el, [y, mode]) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: y, deltaMode: mode, bubbles: true, cancelable: true }));
    }, [deltaY, deltaMode]);
    const start = await distance();
    // Scrolling up zooms in.
    await wheel(-48, 0);
    await expect.poll(distance).toBeLessThan(start);
    const afterPixels = await distance();
    await wheel(-3, 1);
    await expect.poll(distance).toBeLessThan(afterPixels);
    const afterLines = await distance();
    // Three lines of 16px zoom as much as 48 pixels: the same ratio each time.
    expect(afterLines / afterPixels).toBeCloseTo(afterPixels / start, 3);
    await page.context().close();
  });

  itLive('draws with the scene’s own lights: none is dark, a sun is bright', async () => {
    const still = { autoRotate: false, autoRotateSpeed: 0, damping: 0, load: 'visible' as const };
    serve(siteDoc([
      scene('dark', { controls: still, lighting: { ambient: 0 } }),
      scene('bright', { controls: still, lighting: { ambient: 1, directional: { intensity: 5, position: [0, 3, 6], direction: [0, -3, -6] } } }),
    ]));
    const { page } = await open();
    /** The mean brightness (0–255) of a scene's stage as drawn on screen, read back through a 2D canvas. */
    const brightness = async (id: string) => {
      await ready(page, id);
      const shot = await figure(page, id).locator('.pb-scene-stage').screenshot();
      return page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, image.width, image.height);
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) sum += (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
        return sum / (data.length / 4);
      }, shot.toString('base64'));
    };
    const dark = await brightness('dark');
    const bright = await brightness('bright');
    // The page behind is white, so the dark cube shows as a black square on it; the lit one is much lighter.
    expect(bright - dark).toBeGreaterThan(20);
    await page.context().close();
  });

  itLive('dims a hotspot the model hides once the camera settles, by depth rather than by its normal', async () => {
    // Neither hotspot has a normal, so only the depth pass can tell them apart: one on the front face, one behind.
    serve(siteDoc([scene('a', {
      camera: { type: 'perspective', fov: 45, position: [0, 0, 6] },
      controls: { autoRotate: false, autoRotateSpeed: 0, damping: 0, load: 'visible' },
      hotspots: [
        { id: 'front', type: 'info', label: 'Front', position: [0, 0, 1] },
        { id: 'back', type: 'info', label: 'Back', position: [0, 0, -1] },
      ],
    })]));
    const { page } = await open();
    await ready(page);
    const dimmed = (id: string) => figure(page).locator(`[data-pb-hotspot-id="${id}"]`).evaluate((el) => el.hasAttribute('data-pb-dim'));
    await expect.poll(() => dimmed('back')).toBe(true);
    expect(await dimmed('front')).toBe(false);
    // Both stay in the tab order.
    expect(await figure(page).locator('summary').count()).toBe(2);
    await page.context().close();
  });

  itLive('zooms with a pinch: fingers apart move in, together move out', async () => {
    // No hotspots, so the fingers land on the canvas and not on a hotspot's label.
    serve(siteDoc([scene('a', { controls: { autoRotate: false, autoRotateSpeed: 0, damping: 0, load: 'visible' }, hotspots: [] })]));
    const { page, errors } = await open({ hasTouch: true });
    await ready(page);
    const distance = async () => Number((await camera(page))!.split(' ')[2]);
    const stage = figure(page).locator('.pb-scene-stage');
    /**
     * Two touch pointers `gap` px either side of the stage's centre. The viewer pinches on pointer events alone, so
     * these are dispatched as PointerEvents, which every engine runs through the same handler (CDP's touch input
     * was Chromium's only). A dispatched pointer is never an active one, so `setPointerCapture` throws NotFoundError
     * for it on every engine, as the spec says, before the viewer records it: the stage's own is replaced with a no-op.
     * Capture only keeps a finger's moves once it leaves the stage, and these stay on it.
     */
    await stage.evaluate((el) => {
      el.setPointerCapture = () => {};
    });
    const touch = (type: 'pointerdown' | 'pointermove' | 'pointerup', gap: number) => stage.evaluate((el, [kind, half]) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      const [cx, cy] = [left + width / 2, top + height / 2];
      for (const [pointerId, x] of [[11, cx - half], [12, cx + half]] as const) {
        el.dispatchEvent(new PointerEvent(kind, {
          pointerId, pointerType: 'touch', isPrimary: pointerId === 11, clientX: x, clientY: cy,
          button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
        }));
      }
    }, [type, gap] as const);
    const pinch = async (from: number, to: number) => {
      await touch('pointerdown', from);
      for (let step = 1; step <= 5; step += 1) await touch('pointermove', from + ((to - from) * step) / 5);
      await touch('pointerup', to);
    };
    const start = await distance();
    await pinch(30, 90);
    await expect.poll(distance).toBeLessThan(start);
    const nearer = await distance();
    await pinch(90, 30);
    await expect.poll(distance).toBeGreaterThan(nearer);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  it('shows the static list when WebGL2 is not available', async () => {
    serve(siteDoc([scene('a')]));
    const context = await browser!.newContext();
    await context.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        return type === 'webgl2' ? null : (getContext as (...args: unknown[]) => unknown).call(this, type, ...rest);
      } as typeof getContext;
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => {
      if (!RESIZE_LOOP.test(error.message)) errors.push(error.message);
    });
    await page.goto(`${origin}/`);
    await figure(page).scrollIntoViewIfNeeded();
    await expect.poll(() => status(page)).toBe('poster');
    expect(await figure(page).locator('canvas').count()).toBe(0);
    expect(await figure(page).getAttribute('class')).not.toContain('pb-scene-live');
    expect(await figure(page).locator('[data-pb-hotspot-id="about"] a').isVisible()).toBe(true);
    expect(await figure(page).locator('[data-pb-hotspot-id="ping"]').isHidden()).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("falls back to the static list under a CSP without 'wasm-unsafe-eval', with one warning and no errors", async () => {
    serve(siteDoc([scene('a'), scene('b')]));
    const { page, errors, uncaught, warnings } = await open({}, '?csp=strict');
    await figure(page, 'b').scrollIntoViewIfNeeded();
    await page.waitForTimeout(1000);
    expect(await page.locator('canvas').count()).toBe(0);
    expect(await figure(page).locator('[data-pb-hotspot-id="about"] a').isVisible()).toBe(true);
    // The boot script finds out whether it may compile Wasm by trying, in a try/catch: no API says what the CSP
    // allows, and the header cannot be read from the page. Firefox logs its own report of that refused compile as a
    // console error, though the page catches it and nothing goes wrong. That one message, from the boot script, is
    // the browser's and is let through on Firefox only; anything else, and any uncaught exception, still fails.
    expect(uncaught).toEqual([]);
    const firefoxReport = /^\[JavaScript Error: "Content-Security-Policy: The page’s settings blocked WebAssembly \(script-src\) from being executed because it violates the following directive: “script-src 'self'” \(Missing 'wasm-unsafe-eval' or 'unsafe-eval'\)" \{file: "http:\/\/127\.0\.0\.1:\d+\/assets\/scene-boot\.[0-9a-f]+\.js" line: \d+\}\]$/;
    expect(errors.filter((text) => !(engine === 'firefox' && firefoxReport.test(text)))).toEqual([]);
    expect(warnings.filter((text) => text.includes('[pb-scene]'))).toHaveLength(1);
    await page.context().close();
  });

  it('works as a list of links without JavaScript', async () => {
    serve(siteDoc([scene('a')]));
    const { page } = await open({ javaScriptEnabled: false });
    const link = figure(page).locator('[data-pb-hotspot-id="about"] a');
    expect(await link.isVisible()).toBe(true);
    expect(await figure(page).locator('[data-pb-hotspot-id="side"]').isHidden()).toBe(true);
    await link.click();
    await page.waitForURL(`${origin}/about`);
    await page.context().close();
  });

  itLive('keeps at most four WebGL contexts alive, sending the oldest back to its poster', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    serve(siteDoc(ids.map((id) => scene(id))));
    const { page, errors } = await open();
    // A scene is evicted while the next one starts, before it is ready, so nothing is left to wait for here.
    for (const id of ids) await ready(page, id);
    const live = await page.locator('[data-pb-scene].pb-scene-ready canvas').count();
    expect(live).toBeLessThanOrEqual(4);
    expect(await page.locator('[data-pb-scene-status="poster"]').count()).toBeGreaterThanOrEqual(2);
    // The scene seen longest ago went first.
    expect(await status(page, 'a')).toBe('poster');
    expect(errors).toEqual([]);
    await page.context().close();
  });

  itLive('shows an error, and keeps the poster and list, for a model that will not load', async () => {
    serve(siteDoc([scene('a', { modelAssetId: 'broken' })]));
    const { page } = await open();
    await figure(page).scrollIntoViewIfNeeded();
    await expect.poll(() => status(page), { timeout: 20_000 }).toBe('error');
    expect(await figure(page).locator('.pb-scene-status').textContent()).toBe('The 3D model could not be read.');
    expect(await figure(page).locator('.pb-scene-poster').isVisible()).toBe(true);
    expect(await figure(page).locator('[data-pb-hotspot-id="about"] a').isVisible()).toBe(true);
    expect(await figure(page).getAttribute('aria-busy')).toBeNull();
    await page.context().close();
  });
});

describe('a 3D page served by pb-host', () => {
  /** The pb-host serving the published site `cubes`, with the policies the publisher wrote in `_headers`. */
  async function hostSite(doc: SiteDocument): Promise<{ url: string; close: () => Promise<void> }> {
    const result = publishSite(doc, { sceneRuntime: sceneRuntimeFiles() });
    if (!result.ok) throw new Error(result.errors.map((error) => error.message).join('\n'));
    const root = await mkdtemp(join(tmpdir(), 'pb-host-'));
    const store = await HostStore.open(root);
    const files = new Map<string, string | Uint8Array>([...result.files.map((file) => [file.path, file.content] as const), ['models/cube.glb', cubeGlb()]]);
    const hash = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex');
    const list = [...files].map(([path, content]) => ({ path, sha256: hash(content), size: Buffer.byteLength(content) }));
    const { deploy, missing } = await store.createDeploy('cubes', list, true);
    for (const content of files.values()) {
      if (missing.includes(hash(content))) await store.putBlob('cubes', deploy.id, hash(content), (async function* () { yield Buffer.from(content); })());
    }
    await store.finishDeploy('cubes', deploy.id);
    let handle: Host['handle'] = () => undefined;
    const hostServer = createServer((req, res) => handle(req, res));
    await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
    const { port } = hostServer.address() as AddressInfo;
    handle = createHost({ store, sitesUrl: `http://localhost:${port}`, allowedOrigins: [] }).handle;
    return {
      url: `http://cubes.localhost:${port}`,
      close: async () => {
        hostServer.closeAllConnections();
        await new Promise((resolve) => hostServer.close(resolve));
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  const compileWasm = (page: Page) =>
    page.evaluate(() => WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(() => 'compiled', (error: unknown) => String(error)));

  itLive('draws the scene under its page\'s policy, while a text page of the site may not compile Wasm', async () => {
    const site = await hostSite(siteDoc([scene('a')]));
    const context = await browser!.newContext({ viewport: { width: 800, height: 600 } });
    try {
      const page = await context.newPage();
      const violations: string[] = [];
      page.on('console', (message) => {
        if (message.text().includes('Content Security Policy')) violations.push(message.text());
      });
      const home = await page.goto(`${site.url}/`);
      expect(home?.headers()['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
      await ready(page);
      expect(await compileWasm(page)).toBe('compiled');
      expect(violations).toEqual([]);
      const about = await page.goto(`${site.url}/about/`);
      expect(about?.headers()['content-security-policy']).toContain("script-src 'self';");
      expect(await compileWasm(page)).toMatch(/CompileError|EvalError/);
    } finally {
      await context.close();
      await site.close();
    }
  });
});

describe('the cube fixture', () => {
  it('is the GLB its generator writes, under 2 KB', () => {
    const committed = readFileSync(new URL('../test/fixtures/cube.glb', import.meta.url));
    expect(Buffer.from(cubeGlb()).equals(committed)).toBe(true);
    expect(committed.length).toBeLessThan(2048);
  });
});
