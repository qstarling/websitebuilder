/**
 * The vector editor in a real browser: drawing, the pen, editing points, the keyboard, lining up at another width,
 * and a rotation that is saved. Like editor.browser.test.ts it drives the dev server with Playwright's Chromium,
 * and needs it installed, or SKIP_BROWSER=1 to skip.
 */
import { fileURLToPath } from 'node:url';
import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { chromium, type Browser, type FrameLocator, type Page } from 'playwright';
import { throttle } from './test/browser-throttle';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';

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
    // A dependency cache of its own: the browser test files run at once, each with a dev server, and servers
    // sharing one cache replace each other's optimized dependencies while pages are loading them.
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-vector-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('vector.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) return context.skip();
  page = await (await browser.newContext()).newPage();
  await startCoverage(page);
  await throttle(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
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

/** The logo, a second vector below it and a heading below that. */
function twoVectorsDocument(): SiteDocument {
  const doc = vectorDocument();
  doc.nodes.badge = {
    id: 'badge',
    type: 'vector',
    parentId: 'home',
    order: 1,
    layout: [{ breakpoint: 'base', x: 40, y: 180, width: 200, height: 100 }],
    properties: { label: 'Badge', viewBox: '0 0 200 100', shapes: [{ id: 'dot', type: 'ellipse', cx: 100, cy: 50, rx: 30, ry: 30, fill: '#333' }] },
  };
  doc.nodes.note = {
    id: 'note',
    type: 'heading',
    parentId: 'home',
    order: 2,
    layout: [{ breakpoint: 'base', x: 40, y: 320, width: 200, height: 40 }],
    properties: { text: 'Note', level: 2 },
  };
  return doc;
}

const canvas = (): FrameLocator => page.frameLocator('iframe[title="Page canvas"]');
const overlay = () => canvas().locator('svg.vector-overlay');
const shapeIds = () => canvas().locator('[data-node-id="logo"] > *').count();

async function openVectorDocument(doc = vectorDocument()) {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import document' });
  await dialog.locator('textarea').fill(JSON.stringify(doc));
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

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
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
    // Enter on a focused button is the button's: here it starts editing the shapes.
    await page.getByRole('button', { name: 'Edit shapes' }).press('Enter');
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

  it('picks tools by letter only with a vector selected, and Escape puts a tool down', async () => {
    const pressed = (name: string) => page.getByRole('button', { name, exact: true }).getAttribute('aria-pressed');
    await openVectorDocument();
    await page.locator('body').press('r');
    expect(await pressed('Rectangle')).toBe('false');
    await page.locator('.layer-item', { hasText: 'Logo' }).click();
    await page.keyboard.press('r');
    expect(await pressed('Rectangle')).toBe('true');
    await page.keyboard.press('Escape');
    expect(await pressed('Select')).toBe('true');
    // Enter on a focused button stays the button's own.
    await page.getByRole('button', { name: 'Delete element' }).press('Enter');
    await expect.poll(() => canvas().locator('[data-node-id="logo"]').count()).toBe(0);
  });

  it('says what the pen needs when there is no vector to draw in', async () => {
    await page.getByRole('button', { name: 'Pen', exact: true }).click();
    const frame = (await page.locator('iframe[title="Page canvas"]').boundingBox())!;
    await page.mouse.click(frame.x + 80, frame.y + 80);
    await expect.poll(() => page.locator('.status').textContent()).toBe('Select or draw a vector first to use the pen.');
  });

  /** Draws two pen anchors in the logo and leaves the path unfinished. */
  async function startPenPath() {
    await openVectorDocument(twoVectorsDocument());
    await editVector();
    await page.keyboard.press('p');
    for (const [x, y] of [[20, 70], [60, 90]] as const) {
      const point = await at(x, y);
      await page.mouse.click(point.x, point.y);
    }
    await canvas().locator('.vector-pen').waitFor();
  }

  it('finishes a pen path in the vector it was drawn in when another vector is selected, as one step', async () => {
    await startPenPath();
    const badge = () => canvas().locator('[data-node-id="badge"]').innerHTML();
    const before = await badge();
    await canvas().locator('[data-node-id="badge"] ellipse').click();
    await expect.poll(async () => (await pathData()).length).toBe(2);
    expect((await pathData())[1]).toBe('M20 70 L60 90');
    expect(await badge()).toBe(before);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await pathData()).length).toBe(1);
    expect(await badge()).toBe(before);
  });

  it('finishes a pen path in its vector when an element that is not a vector is selected', async () => {
    await startPenPath();
    await canvas().locator('[data-node-id="note"]').click();
    await expect.poll(async () => (await pathData()).length).toBe(2);
    expect((await pathData())[1]).toBe('M20 70 L60 90');
  });

  it('resizes from a corner handle, and one Undo puts it back', async () => {
    await openVectorDocument();
    await editVector();
    const rect = canvas().locator('[data-node-id="logo"] rect');
    await page.mouse.click((await at(40, 30)).x, (await at(40, 30)).y);
    await canvas().locator('[data-handle="se"]').waitFor();
    await drag(await at(70, 50), await at(90, 60));
    await expect.poll(() => rect.getAttribute('width')).toBe('80');
    expect(await rect.getAttribute('height')).toBe('50');
    expect([await rect.getAttribute('x'), await rect.getAttribute('y')]).toEqual(['10', '10']);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => rect.getAttribute('width')).toBe('60');
  });

  it('rotates with the rotate handle in 15° steps with Shift', async () => {
    await openVectorDocument();
    await editVector();
    await page.mouse.click((await at(40, 30)).x, (await at(40, 30)).y);
    await canvas().locator('[data-rotate]').waitFor();
    // From straight above the centre (40, 30) to a little below its right: a quarter turn, snapped.
    await page.keyboard.down('Shift');
    await drag(await at(40, -12), await at(80, 33));
    await page.keyboard.up('Shift');
    await expect.poll(() => canvas().locator('[data-node-id="logo"] rect').getAttribute('transform')).toBe('rotate(90 40 30)');
  });

  it('selects every shape a marquee touches', async () => {
    await openVectorDocument();
    await editVector();
    await drag(await at(3, 3), await at(195, 95));
    await expect.poll(() => page.locator('.status').textContent()).toBe('Selected 2 shapes');
  });

  it('turns a rect into a path to edit its points, only when that is accepted', async () => {
    await openVectorDocument();
    await editVector();
    const point = await at(40, 30);
    page.once('dialog', (dialog) => void dialog.dismiss());
    await page.mouse.dblclick(point.x, point.y);
    await expect.poll(() => page.getByRole('button', { name: 'Select', exact: true }).getAttribute('aria-pressed')).toBe('true');
    expect(await canvas().locator('[data-node-id="logo"] rect').count()).toBe(1);

    page.once('dialog', (dialog) => void dialog.accept());
    await page.mouse.dblclick(point.x, point.y);
    await expect.poll(() => canvas().locator('[data-node-id="logo"] rect').count()).toBe(0);
    expect((await pathData())[0]).toBe('M10 10 L70 10 L70 50 L10 50 Z');
  });

  it('makes an anchor smooth with a double-click', async () => {
    await openVectorDocument();
    await editVector();
    await page.mouse.click((await at(140, 20)).x, (await at(140, 20)).y);
    await page.keyboard.press('a');
    await canvas().locator('.vector-anchor').first().waitFor();
    const corner = await at(180, 20);
    await page.mouse.dblclick(corner.x, corner.y);
    await expect.poll(async () => (await pathData())[0]).toMatch(/^M100 20 C/);
  });

  it('duplicates and restacks shapes with the keyboard', async () => {
    await openVectorDocument();
    await editVector();
    const tags = () => canvas().locator('[data-node-id="logo"] > *').evaluateAll((els) => els.map((el) => el.tagName.toLowerCase()));
    await page.mouse.click((await at(40, 30)).x, (await at(40, 30)).y);
    await page.keyboard.press('Control+]');
    await expect.poll(tags).toEqual(['path', 'rect']);
    await page.keyboard.press('Control+d');
    await expect.poll(tags).toEqual(['path', 'rect', 'rect']);
    await page.keyboard.press('Control+Shift+[');
    await expect.poll(tags).toEqual(['rect', 'path', 'rect']);
  });

  it('drops a drag when Escape is pressed in the middle of it', async () => {
    await openVectorDocument();
    await editVector();
    const rect = canvas().locator('[data-node-id="logo"] rect');
    const from = await at(40, 30);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 30, from.y + 20, { steps: 5 });
    await expect.poll(() => rect.getAttribute('x')).not.toBe('10');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(() => rect.getAttribute('x')).toBe('10');
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
  });

  it('changes a polygon\u2019s sides with the arrow keys while it is drawn on the page', async () => {
    await page.getByRole('button', { name: 'Polygon', exact: true }).click();
    const frame = (await page.locator('iframe[title="Page canvas"]').boundingBox())!;
    await page.mouse.move(frame.x + 60, frame.y + 60);
    await page.mouse.down();
    await page.mouse.move(frame.x + 160, frame.y + 160, { steps: 5 });
    await page.keyboard.press('ArrowUp');
    await page.mouse.up();
    const points = await canvas().locator('svg.pb-vector polygon').getAttribute('points');
    expect(points?.split(' ')).toHaveLength(7);
  });

  it('draws the overlay and the size badge on the vector, below a site header', async () => {
    const doc = vectorDocument();
    doc.site = { name: 'Studio', nav: [{ label: 'Home', page: 'home' }], header: {} };
    await openVectorDocument(doc);
    const header = (await canvas().locator('header[data-pb-chrome]').boundingBox())!;
    expect(header.height).toBeGreaterThan(20);
    await editVector();
    const logo = (await canvas().locator('[data-node-id="logo"]').boundingBox())!;
    const drawn = (await overlay().boundingBox())!;
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(drawn[key]).toBeCloseTo(logo[key], 0);
    const badge = (await canvas().locator('.frame-badge').boundingBox())!;
    expect(badge.x).toBeCloseTo(logo.x, 0);
    expect(badge.y).toBeCloseTo(logo.y + logo.height + 6, 0);
  });

  it('draws nothing from a drag in the site header, and draws from a drag on the page below it', async () => {
    const doc = vectorDocument();
    doc.site = { name: 'Studio', nav: [{ label: 'Home', page: 'home' }], header: {} };
    await openVectorDocument(doc);
    const vectors = () => canvas().locator('svg.pb-vector').count();
    expect(await vectors()).toBe(1);
    const header = (await canvas().locator('header[data-pb-chrome]').boundingBox())!;
    await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
    // Playwright's mouse waits forever on a drag the canvas leaves to the browser, so this one is sent as the
    // pointer events the frame gets: the header is inert, so they go to what is under it.
    const frame = (await page.locator('iframe[title="Page canvas"]').boundingBox())!;
    const under = canvas().locator('.page-html');
    const send = (type: string, x: number, y: number) =>
      under.dispatchEvent(type, { bubbles: true, button: 0, buttons: 1, pointerId: 1, isPrimary: true, clientX: header.x - frame.x + x, clientY: header.y - frame.y + y });
    await send('pointerdown', 300, 4);
    await send('pointermove', 360, 10);
    await send('pointermove', 420, header.height - 4);
    await send('pointerup', 420, header.height - 4);
    expect(await vectors()).toBe(1);
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);

    const main = (await canvas().locator('main[data-page-id]').boundingBox())!;
    await drag({ x: main.x + 300, y: main.y + 40 }, { x: main.x + 420, y: main.y + 120 });
    await expect.poll(vectors).toBe(2);
    const drawn = (await canvas().locator('svg.pb-vector').nth(1).boundingBox())!;
    expect(drawn.x).toBeCloseTo(main.x + 300, 0);
    expect(drawn.y).toBeCloseTo(main.y + 40, 0);
  });

  it('keeps the overlay on the vector when the site header changes height, also after an edit', async () => {
    const doc = vectorDocument();
    doc.site = { name: 'Studio', nav: [{ label: 'Home', page: 'home' }], header: {} };
    await openVectorDocument(doc);
    await editVector();
    const logo = canvas().locator('[data-node-id="logo"]');
    const header = canvas().locator('header[data-pb-chrome]');
    /** Gives the header more height, as an image in it without set dimensions does when it loads, and checks the overlay follows the vector down. */
    async function growHeader(by: number) {
      const before = (await logo.boundingBox())!;
      await header.evaluate((element: HTMLElement, padding) => { element.style.paddingTop = `${padding}px`; }, by);
      await expect.poll(async () => (await logo.boundingBox())!.y).toBeCloseTo(before.y + by, 0);
      const moved = (await logo.boundingBox())!;
      await expect.poll(async () => (await overlay().boundingBox())!.y).toBeCloseTo(moved.y, 0);
      const drawn = (await overlay().boundingBox())!;
      for (const key of ['x', 'y', 'width', 'height'] as const) expect(drawn[key]).toBeCloseTo(moved[key], 0);
    }
    await growHeader(80);

    // An edit renders the page again, header and all: the new header is watched in its turn.
    await header.evaluate((element) => element.setAttribute('data-test-old', ''));
    const box = await at(40, 30);
    await page.mouse.click(box.x, box.y);
    await page.locator('input[name="shape-rotation"]').fill('45');
    await page.locator('input[name="shape-rotation"]').press('Enter');
    await expect.poll(() => canvas().locator('header[data-test-old]').count()).toBe(0);
    await growHeader(40);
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
