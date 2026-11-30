/**
 * The vector editor in a real browser: drawing, the pen, editing points, the keyboard, lining up at another width,
 * and a rotation that is saved. Like editor.browser.test.ts it drives the dev server with Playwright's Chromium,
 * and needs it installed, or SKIP_BROWSER=1 to skip.
 */
import { fileURLToPath } from 'node:url';
import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { chromium, type Browser, type FrameLocator, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let url = '';
let page: Page;

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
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

beforeEach(async (context) => {
  if (!browser) return context.skip();
  page = await (await browser.newContext()).newPage();
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  await page?.context().close();
});

/** A page holding one vector, 200 × 100 px with a viewBox of the same size: one unit is one pixel. */
function vectorDocument(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.logo = {
    id: 'logo',
    type: 'vector',
    parentId: 'home',
    order: 0,
    layout: [{ breakpoint: 'base', x: 40, y: 40, width: 200, height: 100 }],
    properties: {
      label: 'Logo',
      viewBox: '0 0 200 100',
      shapes: [
        { id: 'box', type: 'rect', x: 10, y: 10, width: 60, height: 40, fill: '#333' },
        { id: 'wave', type: 'path', d: 'M100 20 L180 20 L180 80', fill: 'none', stroke: '#000', strokeWidth: 2 },
      ],
    },
  };
  return doc;
}

const canvas = (): FrameLocator => page.frameLocator('iframe[title="Page canvas"]');
const overlay = () => canvas().locator('svg.vector-overlay');
const shapeIds = () => canvas().locator('[data-node-id="logo"] > *').count();

async function openVectorDocument() {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import document' });
  await dialog.locator('textarea').fill(JSON.stringify(vectorDocument()));
  await dialog.getByRole('button', { name: 'Import as new project' }).click();
  await canvas().locator('[data-node-id="logo"]').waitFor();
}

/** Selects the vector and starts editing its shapes, as a double-click on it does. */
async function editVector() {
  await canvas().locator('[data-node-id="logo"]').dblclick({ position: { x: 150, y: 90 } });
  await overlay().waitFor();
}

/** Where a point of the vector's viewBox is in the page's coordinates (one unit is one px here). */
async function at(x: number, y: number) {
  const box = (await canvas().locator('[data-node-id="logo"]').boundingBox())!;
  return { x: box.x + x, y: box.y + y };
}

async function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

const pathData = (id = 'logo') => canvas().locator(`[data-node-id="${id}"] path`).evaluateAll((paths) => paths.map((p) => p.getAttribute('d')));

describe('vector editor', () => {
  it('draws a new vector with the rectangle tool, and one Undo removes it', async () => {
    const vectors = () => canvas().locator('svg.pb-vector').count();
    expect(await vectors()).toBe(0);
    await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
    const frame = (await page.locator('iframe[title="Page canvas"]').boundingBox())!;
    await drag({ x: frame.x + 60, y: frame.y + 60 }, { x: frame.x + 180, y: frame.y + 140 });
    await expect.poll(vectors).toBe(1);
    const drawn = canvas().locator('svg.pb-vector rect');
    expect(await drawn.getAttribute('width')).toBe('120');
    expect(await drawn.getAttribute('height')).toBe('80');
    // Back to Select after one shape, and the new vector is being edited.
    expect(await page.getByRole('button', { name: 'Select', exact: true }).getAttribute('aria-pressed')).toBe('true');
    await overlay().waitFor();

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(vectors).toBe(0);
  });

  it('draws a closed curve with the pen, published as the path it shows', async () => {
    await openVectorDocument();
    await editVector();
    await page.keyboard.press('p');
    const corner = await at(20, 70);
    await page.mouse.click(corner.x, corner.y);
    // A drag pulls out the handles of a smooth anchor.
    await drag(await at(60, 70), await at(70, 90));
    const third = await at(40, 88);
    await page.mouse.click(third.x, third.y);
    // A click on the first anchor closes the path.
    await page.mouse.click(corner.x, corner.y);
    await expect.poll(async () => (await pathData()).length).toBe(2);
    expect((await pathData())[1]).toBe('M20 70 C20 70 50 50 60 70 C70 90 40 88 40 88 Z');
    expect(await shapeIds()).toBe(3);
  });

  it('snaps a dragged anchor to another anchor', async () => {
    await openVectorDocument();
    await editVector();
    const wave = await at(140, 20);
    await page.mouse.click(wave.x, wave.y);
    await page.keyboard.press('a');
    await canvas().locator('.vector-anchor').first().waitFor();
    // The last anchor (180, 80) dragged to x 103: 3px from the first anchor's x, so it lines up with it.
    await drag(await at(180, 80), await at(103, 60));
    await expect.poll(async () => (await pathData())[0]).toBe('M100 20 L180 20 L100 60');
  });

  it('can be edited with the keyboard alone: Tab to an anchor, nudge it, undo', async () => {
    await openVectorDocument();
    await page.locator('.layer-item', { hasText: 'Logo' }).click();
    await page.keyboard.press('Enter');
    await overlay().waitFor();
    await page.keyboard.press('Control+a');
    await expect.poll(() => page.locator('.status').textContent()).toBe('Selected 2 shapes');
    // Only the path: Escape clears the selection, then the panel's list picks it.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^path/ }).press('Enter');
    await page.keyboard.press('a');
    const first = canvas().locator('.vector-anchor').first();
    await first.waitFor();
    for (let i = 0; i < 20 && !(await first.evaluate((el) => el === el.ownerDocument.activeElement)); i++) await page.keyboard.press('Tab');
    expect(await first.getAttribute('aria-label')).toBe('Anchor 1 of 3, x 100, y 20');
    await first.press('ArrowRight');
    await first.press('Shift+ArrowDown');
    await expect.poll(async () => (await pathData())[0]).toBe('M101 30 L180 20 L180 80');
    await first.press('Control+z');
    await expect.poll(async () => (await pathData())[0]).toBe('M100 20 L180 20 L180 80');
  });

  it('lines the overlay up with the vector at Mobile width', async () => {
    await openVectorDocument();
    await page.getByRole('button', { name: 'Mobile' }).click();
    await editVector();
    await expect.poll(async () => {
      const drawn = (await canvas().locator('[data-node-id="logo"]').boundingBox())!;
      const over = (await overlay().boundingBox())!;
      return Math.max(Math.abs(drawn.x - over.x), Math.abs(drawn.y - over.y), Math.abs(drawn.width - over.width), Math.abs(drawn.height - over.height));
    }).toBeLessThanOrEqual(1);
  });

  it('keeps a 45° rotation after a reload', async () => {
    await openVectorDocument();
    await editVector();
    const box = await at(40, 30);
    await page.mouse.click(box.x, box.y);
    await page.locator('input[name="shape-rotation"]').fill('45');
    await page.locator('input[name="shape-rotation"]').press('Enter');
    const transform = () => canvas().locator('[data-node-id="logo"] rect').getAttribute('transform');
    await expect.poll(transform).toBe('rotate(45 40 30)');
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    await page.reload();
    await canvas().locator('[data-node-id="logo"]').waitFor();
    expect(await transform()).toBe('rotate(45 40 30)');
  });
});
