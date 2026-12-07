/**
 * The Timeline dock in a real browser, on the dev server like editor.browser.test.ts: it loads only when opened, is
 * usable with the keyboard alone, scrubs the canvas, saves one undo step per drag or run of nudges, and drops a drag
 * on Escape. Needs Chromium, or SKIP_BROWSER=1 to skip.
 */
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';
import { timelinePage } from './test-documents';

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;
/** The source modules the page has fetched, by path. */
let fetched: string[] = [];

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    launchError = error;
    if (process.env.SKIP_BROWSER === '1') console.warn('\n[timeline.browser.test] SKIPPED: Chromium could not be launched and SKIP_BROWSER=1 is set.\n');
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own, as each browser test file has (see editor.browser.test.ts).
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-timeline-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('timeline.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) {
    if (process.env.SKIP_BROWSER === '1') return context.skip();
    throw new Error(
      'Chromium could not be launched, so the timeline browser tests cannot run. Install it with '
      + '`pnpm exec playwright install chromium`, or set SKIP_BROWSER=1 to skip them.\n'
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  page = await (await browser.newContext()).newPage();
  await startCoverage(page);
  fetched = [];
  page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const importer = page.getByRole('dialog', { name: 'Import document' });
  await importer.locator('textarea').fill(JSON.stringify(timelinePage()));
  await importer.getByRole('button', { name: 'Import as new project' }).click();
  await canvas().locator('[data-node-id="hero"]').click();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
  await page?.context().close();
});

const canvas = () => page.frameLocator('iframe[title="Page canvas"]');
const dock = () => page.getByRole('region', { name: 'Motion timeline' });
const slider = (name: string | RegExp) => dock().getByRole('slider', { name });
const valueText = (target: Locator) => target.getAttribute('aria-valuetext');
const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? null);
const opacity = (id: string) => canvas().locator(`[data-node-id="${id}"]`).evaluate((el) => getComputedStyle(el).opacity);
const undo = () => page.getByRole('button', { name: 'Undo', exact: true }).click();

/** Opens the dock from the Animation panel's button with the keyboard. */
async function openDock(): Promise<void> {
  await page.getByRole('button', { name: 'Open timeline' }).focus();
  await page.keyboard.press('Enter');
  await dock().waitFor();
}

/** Drags `target` by `dx` px with the mouse; `beforeUp` runs while the button is still down. */
async function drag(target: Locator, dx: number, beforeUp?: () => Promise<void>): Promise<void> {
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + dx / 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await beforeUp?.();
  await page.mouse.up();
}

describe('timeline dock', () => {
  it('loads only when opened, and scrubs the canvas from the keyboard alone', async () => {
    expect(fetched.some((path) => path.endsWith('/TimelineDock.tsx'))).toBe(false);
    await openDock();
    expect(fetched.some((path) => path.endsWith('/TimelineDock.tsx'))).toBe(true);
    expect(await page.evaluate(() => (document.activeElement as HTMLSelectElement).name)).toBe('timeline-cue');
    expect(await dock().locator('select[name="timeline-cue"]').inputValue()).toBe('load');
    for (let tabs = 0; tabs < 8 && (await focusedLabel()) !== 'Playhead'; tabs++) await page.keyboard.press('Tab');
    expect(await focusedLabel()).toBe('Playhead');
    await page.keyboard.press('End');
    await expect.poll(() => opacity('hero')).toBe('0.8');
    expect(await valueText(slider('Playhead'))).toBe('1 s of 1 s');
    await page.keyboard.press('Home');
    await expect.poll(() => opacity('hero')).toBe('0.2');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(() => opacity('hero')).toBe('0.26');
  });

  it('saves five nudges of a bar as one undo step, and plays the cue', async () => {
    await openDock();
    const bar = slider('Start of Hero');
    expect(await valueText(bar)).toBe('Hero, rise, starts at 0 ms');
    await bar.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect.poll(() => valueText(bar)).toBe('Hero, rise, starts at 50 ms');
    await expect.poll(() => page.locator('.animation-section input[name="animation-delay-0"]').inputValue()).toBe('50');
    await undo();
    await expect.poll(() => valueText(bar)).toBe('Hero, rise, starts at 0 ms');
    await page.getByRole('button', { name: 'Redo' }).waitFor();
    await dock().getByRole('button', { name: 'Play' }).click();
    await expect.poll(() => dock().getByRole('status').textContent()).toContain('Playing On load, 1 s');
    await dock().getByRole('button', { name: 'Stop' }).click();
    await expect.poll(() => dock().getByRole('status').textContent()).toMatch(/^Stopped at /);
  });

  it('saves a keyframe drag once, and leaves the document alone when Escape drops one', async () => {
    await openDock();
    await dock().getByRole('button', { name: 'Keyframes of Hero, rise' }).click();
    const last = slider('Keyframe of Hero').last();
    expect(await valueText(last)).toBe('Keyframe at 100 %, 1 s');
    // At zoom 1 a second is 240 px: -48 px is 200 ms, 20 % of the play.
    await drag(last, -48);
    await expect.poll(() => valueText(last)).toBe('Keyframe at 80 %, 800 ms, selected');
    await undo();
    await expect.poll(() => valueText(last)).toBe('Keyframe at 100 %, 1 s, selected');
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
    await drag(last, -48, async () => {
      await expect.poll(() => valueText(last)).toBe('Keyframe at 80 %, 800 ms, selected');
      await page.keyboard.press('Escape');
    });
    await expect.poll(() => valueText(last)).toBe('Keyframe at 100 %, 1 s, selected');
    // Escape dropped the drag only: the dock is still open, and nothing was saved, so there is still nothing to undo.
    await dock().waitFor();
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
  });

  it('saves a keyframe dragged onto another as one step, merged, and keeps nudging the same keyframe after it passes another', async () => {
    await openDock();
    await dock().getByRole('button', { name: 'Keyframes of Hero, rise' }).click();
    const frames = () => slider('Keyframe of Hero').evaluateAll((els) => els.map((el) => el.getAttribute('aria-valuetext')));
    await drag(slider('Keyframe of Hero').last(), -240);
    await expect.poll(frames).toEqual(['Keyframe at 0 %, 0 ms, selected']);
    await undo();
    await expect.poll(frames).toEqual(['Keyframe at 0 %, 0 ms, selected', 'Keyframe at 100 %, 1 s']);
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
    // N adds a frame at the playhead (55 %); the first frame then passes it with Shift+Right, and keeps going.
    await slider('Playhead').focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('PageUp');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect.poll(() => valueText(slider('Playhead'))).toBe('550 ms of 1 s');
    await slider('Keyframe of Hero').first().focus();
    await page.keyboard.press('n');
    await expect.poll(frames).toEqual(['Keyframe at 0 %, 0 ms, selected', 'Keyframe at 55 %, 550 ms', 'Keyframe at 100 %, 1 s']);
    for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(frames).toEqual(['Keyframe at 55 %, 550 ms', 'Keyframe at 60 %, 600 ms, selected', 'Keyframe at 100 %, 1 s']);
    expect(await focusedLabel()).toBe('Keyframe of Hero');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-valuetext'))).toBe('Keyframe at 60 %, 600 ms, selected');
  });

  it('lengthens a timeline from its duration handle', async () => {
    await openDock();
    const duration = slider('Duration of rise');
    await duration.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => valueText(duration)).toBe('1.01 s');
    await expect.poll(() => valueText(slider('Playhead'))).toBe('0 ms of 1.01 s');
  });

  it('changes a stagger\'s step by dragging its second child', async () => {
    await openDock();
    await dock().locator('select[name="timeline-cue"]').selectOption({ label: 'When “List” scrolls into view' });
    const step = slider('Stagger step of List');
    expect(await valueText(step)).toBe('Stagger step 80 ms');
    // 24 px is 100 ms at zoom 1.
    await drag(step, 24);
    await expect.poll(() => valueText(step)).toBe('Stagger step 180 ms');
    await expect.poll(() => dock().getByRole('status').textContent()).toBe('Stagger step 180 ms');
  });

  it('closes on Escape and gives focus back to its opener', async () => {
    await openDock();
    await page.keyboard.press('Escape');
    await expect.poll(() => dock().count()).toBe(0);
    expect(await focusedLabel()).toBe('Open timeline');
  });

  it('gives focus to the Open timeline button shown now when its opener has gone, else to the canvas', async () => {
    const closeDock = async () => {
      await dock().getByRole('button', { name: 'Close' }).click();
      await expect.poll(() => dock().count()).toBe(0);
      return page.evaluate(() => {
        const at = document.activeElement;
        return [at?.hasAttribute('data-timeline-opener') ? 'Open timeline' : at?.className, at?.hasAttribute('data-first-opener')];
      });
    };
    const editCard = async () => {
      await page.locator('.component-name', { hasText: 'Card' }).click();
      await page.getByRole('status').filter({ hasText: 'Editing component' }).waitFor();
    };
    await openDock();
    await page.getByRole('button', { name: 'Open timeline' }).evaluate((el) => el.setAttribute('data-first-opener', ''));
    // Editing a component selects nothing, so the Animation panel and its button go while the dock stays.
    await editCard();
    await expect.poll(() => page.getByRole('button', { name: 'Open timeline' }).count()).toBe(0);
    await page.locator('.layer-item', { hasText: 'Card text' }).click();
    expect(await closeDock()).toEqual(['Open timeline', false]);
    await openDock();
    await editCard();
    await expect.poll(() => page.getByRole('button', { name: 'Open timeline' }).count()).toBe(0);
    expect(await closeDock()).toEqual(['canvas-stage', false]);
  });

  it('shows a component\'s own animation warnings while it is edited', async () => {
    await page.locator('.component-name', { hasText: 'Card' }).click();
    await page.getByRole('status').filter({ hasText: 'Editing component' }).waitFor();
    await page.locator('.layer-item', { hasText: 'Card text' }).click();
    await expect.poll(() => page.locator('.animation-warnings').textContent()).toContain('a keyframe value was skipped');
  });
});
