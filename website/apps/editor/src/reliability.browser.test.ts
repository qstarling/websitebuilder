/**
 * The editor when things go wrong, in a real browser: a panel that fails to render, errors nothing caught, a
 * browser storage that is full, and removals that say so with an Undo. Like editor.browser.test.ts it drives the
 * dev server with Playwright's Chromium, and needs it installed, or SKIP_BROWSER=1 to skip.
 *
 * Panels are made to fail with `globalThis.__pbFail`, which the editor reads only in development (see crash.tsx).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { throttle } from './test/browser-throttle';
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
    // A dependency cache of its own: the browser test files run at once, each with a dev server, and servers
    // sharing one cache replace each other's optimized dependencies while pages are loading them.
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-reliability-test', import.meta.url)),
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
  await throttle(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  await page?.context().close();
});

/** Makes the named panels fail as they render, from the next page load on, until `clearFailures`. */
async function failOnLoad(...panels: string[]) {
  await page.addInitScript((names) => {
    if (sessionStorage.getItem('pb-fail-cleared') === null) (globalThis as { __pbFail?: string[] }).__pbFail = names;
  }, panels);
  await page.reload();
}
async function clearFailures() {
  await page.evaluate(() => {
    sessionStorage.setItem('pb-fail-cleared', '1');
    (globalThis as { __pbFail?: string[] }).__pbFail = [];
  });
}
const crash = (name: string) => page.getByRole('alert').filter({ hasText: `The ${name} stopped working` });
const status = () => page.locator('.status').textContent();
const notice = (text: string) => page.locator('.notice').filter({ hasText: text });
const topUndo = () => page.locator('.top-actions').getByRole('button', { name: 'Undo', exact: true });


describe('a panel that fails to render', () => {
  it('replaces the properties panel with a way out, and the rest of the editor keeps working', async () => {
    await failOnLoad('properties panel');
    const message = crash('properties panel');
    await message.waitFor();
    expect(await message.textContent()).toContain('failed on purpose');
    // Export downloads the open project, as it stands.
    const download = page.waitForEvent('download');
    await message.getByRole('button', { name: 'Export this project as JSON' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.json$/);
    expect(await message.getByRole('button', { name: 'Reload' }).isEnabled()).toBe(true);
    // The canvas and the layers still work.
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').waitFor();
    await clearFailures();
    await message.getByRole('button', { name: 'Try again' }).click();
    await page.getByText('Page title').waitFor();
    expect(await message.count()).toBe(0);
  });

  it('replaces only the canvas when the canvas fails', async () => {
    await failOnLoad('canvas');
    await crash('canvas').waitFor();
    // The properties of an element can still be edited.
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await page.locator('.property-section input[name="text"]').waitFor();
  });

  it('keeps a failing section to itself: the Animation section of an element', async () => {
    await page.evaluate(() => { (globalThis as { __pbFail?: string[] }).__pbFail = ['animation tools']; });
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await crash('animation tools').waitFor();
    await page.locator('.property-section input[name="text"]').fill('Still editable');
    await expect.poll(status).toMatch(/all changes saved/i);
  });

  it('shows a page with Export and Reload, not a blank one, when the whole editor fails', async () => {
    await failOnLoad('editor');
    const heading = page.getByRole('heading', { name: 'The editor stopped because of an error' });
    await heading.waitFor();
    // What was last saved is exported from the browser's storage.
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export this project as JSON' }).click();
    expect((await download).suggestedFilename()).toMatch(/\.json$/);
    await clearFailures();
    // Nothing is unsaved, so Reload reloads at once, without asking.
    await page.getByRole('button', { name: 'Reload' }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    expect(await page.getByRole('alertdialog').count()).toBe(0);
  });
});

describe('errors nothing caught', () => {
  it('shows a notice for an uncaught error and an unhandled rejection, and the editor carries on', async () => {
    await page.evaluate(() => {
      setTimeout(() => { throw new Error('a handler broke'); });
      void Promise.reject(new Error('a promise broke'));
    });
    await notice('a handler broke').waitFor();
    await notice('a promise broke').waitFor();
    expect(await notice('a handler broke').getByRole('button', { name: /Export as JSON/ }).count()).toBe(1);
    await notice('a handler broke').getByRole('button', { name: 'Dismiss' }).click();
    expect(await notice('a handler broke').count()).toBe(0);
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await page.locator('.property-section input[name="text"]').waitFor();
  });
});

describe('a full storage', () => {
  /** Fills localStorage to the brim with keys of its own. */
  const fillStorage = () => page.evaluate(() => {
    let chunk = 'x'.repeat(1 << 20);
    for (let i = 0; chunk.length > 0; i += 1) {
      try {
        localStorage.setItem(`fill-${i}`, chunk);
      } catch {
        chunk = chunk.slice(Math.ceil(chunk.length / 2));
      }
    }
  });
  const freeStorage = () => page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('fill-')) localStorage.removeItem(key);
  });
  const stored = () => page.evaluate(() => {
    const id = localStorage.getItem('portfolio-builder-last-project');
    return localStorage.getItem(`portfolio-builder-project:${id}`) ?? '';
  });

  it('keeps edits in the tab, downloads a copy once, and saves again when there is room', async () => {
    await fillStorage();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const text = page.locator('.property-section input[name="text"]');
    // Longer than the text it replaces, so the document no longer fits.
    const kept = `Kept in the tab ${'.'.repeat(200)}`;
    const download = page.waitForEvent('download');
    await text.fill(kept);
    const copy = await download;
    expect(copy.suggestedFilename()).toMatch(/\.json$/);
    const banner = page.getByRole('alert').filter({ hasText: 'storage is full' });
    await banner.waitFor();
    expect(await status()).toContain('Not saved');
    expect(await stored()).not.toContain('Kept in the tab');
    // The canvas shows the edit: it is in the tab's document.
    await expect.poll(() => page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').textContent()).toBe(kept);

    // A second failed save downloads nothing more.
    let downloads = 0;
    page.on('download', () => { downloads += 1; });
    await text.fill(`${kept}, still`);
    await expect.poll(status).toContain('Not saved');
    await page.waitForTimeout(800);
    expect(downloads).toBe(0);

    await freeStorage();
    await banner.getByRole('button', { name: 'Save again' }).click();
    await expect.poll(status).toMatch(/all changes saved/i);
    expect(await banner.count()).toBe(0);
    expect(await stored()).toContain(`${kept}, still`);
  });

  it('exports the unsaved edits when the editor fails after a save failed for want of room', async () => {
    await fillStorage();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const unsaved = `Only in this tab ${'.'.repeat(200)}`;
    const copy = page.waitForEvent('download');
    await page.locator('.property-section input[name="text"]').fill(unsaved);
    await copy;
    // The whole editor fails now, once it is showing: the crash page replaces it.
    await page.evaluate(() => (globalThis as { __pbFailNow?: (panels: string[]) => void }).__pbFailNow?.(['editor']));
    await page.getByRole('heading', { name: 'The editor stopped because of an error' }).waitFor();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export this project as JSON' }).click();
    const exported = await readFile((await (await download).path())!, 'utf8');
    expect(exported).toContain(unsaved);
    expect(await stored()).not.toContain('Only in this tab');

    // Reload asks first, since the edit is only in this tab, and offers Export.
    await page.evaluate(() => { (globalThis as { __stillHere?: boolean }).__stillHere = true; });
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    const ask = page.getByRole('alertdialog', { name: 'Unsaved changes' });
    await ask.waitFor();
    expect(await page.evaluate(() => (globalThis as { __stillHere?: boolean }).__stillHere)).toBe(true);
    await ask.getByRole('button', { name: 'Cancel' }).click();
    expect(await ask.count()).toBe(0);
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    const again = page.waitForEvent('download');
    await ask.getByRole('button', { name: 'Export them' }).click();
    expect(await readFile((await (await again).path())!, 'utf8')).toContain(unsaved);
    expect(await page.evaluate(() => (globalThis as { __stillHere?: boolean }).__stillHere)).toBe(true);
    // Once exported, reloading is the person's call.
    await ask.getByRole('button', { name: 'Reload now' }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    expect(await page.evaluate(() => (globalThis as { __stillHere?: boolean }).__stillHere)).toBeUndefined();
  });
});

describe('removals say so, with an Undo', () => {
  it('deletes a page with a notice whose Undo brings it back', async () => {
    await page.getByRole('button', { name: 'Add page' }).click();
    await page.getByRole('button', { name: 'Delete page' }).click();
    const deleted = notice('Page “Untitled page” deleted');
    await deleted.waitFor();
    await deleted.getByRole('button', { name: /^Undo/ }).click();
    // The page is back in the stored document.
    await expect.poll(() => page.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project');
      return localStorage.getItem(`portfolio-builder-project:${id}`) ?? '';
    })).toContain('"title":"Untitled page"');
    expect(await deleted.count()).toBe(0);
  });

  it('deletes a timeline with a notice, and dismisses it when something else changes', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const panel = page.locator('.animation-section');
    await panel.locator('select[name="animation-add"]').selectOption({ label: 'New fade' });
    await panel.getByRole('button', { name: 'Delete timeline' }).click();
    const deleted = notice('deleted');
    await deleted.waitFor();
    expect(await deleted.textContent()).toMatch(/Timeline “.+” deleted/);
    // Another edit: Undo would now take that back instead, so the notice goes.
    await page.locator('.property-section input[name="text"]').fill('Changed');
    await expect.poll(() => deleted.count()).toBe(0);
    expect(await topUndo().isEnabled()).toBe(true);
  });

  it('deletes an element with a notice whose Undo puts it back', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await page.getByRole('button', { name: 'Delete element' }).click();
    const deleted = notice('“Avery Stone” deleted');
    await deleted.waitFor();
    await deleted.getByRole('button', { name: /^Undo/ }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
  });
});
