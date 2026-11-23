/**
 * The editor in a real browser: starts Vite on this app and drives it with Playwright's Chromium.
 * Needs Chromium: in CI that is required; locally the tests are skipped if it is not installed
 * (`pnpm exec playwright install chromium`).
 */
import { fileURLToPath } from 'node:url';
import { createEmptyDocument } from '@portfolio-blog/document';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    launchError = error;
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

beforeEach(async (context) => {
  if (!browser) {
    if (process.env.CI) throw launchError;
    context.skip();
    return;
  }
  page = await browser.newPage();
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  await page?.close();
});

/** The Content panel's input for property `key` of the selected element. */
const contentInput = (key: string) => page.locator(`.property-section input[name="${key}"]`);
const focusedValue = () => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value ?? null);

describe('editor', () => {
  it('keeps focus in a Content field while typing (H1)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.click();
    await input.press('End');
    await page.keyboard.type('XYZ');

    await expect.poll(() => input.inputValue()).toBe('Avery StoneXYZ');
    expect(await input.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await focusedValue()).toBe('Avery StoneXYZ');
    await expect.poll(() => page.locator('.page-preview [data-node-id="name"]').textContent()).toBe('Avery StoneXYZ');
  });

  it('marks a rejected edit, then puts the saved value back (M2)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const level = contentInput('level');
    await level.fill('abc');
    await expect.poll(() => level.getAttribute('aria-invalid')).toBe('true');
    expect(await page.getByRole('alert').textContent()).toBe('Not saved: enter a number.');

    // Leaving the field reverts it to what is saved and says so.
    await level.blur();
    await expect.poll(() => level.inputValue()).toBe('1');
    expect(await page.getByRole('alert').textContent()).toMatch(/last saved value/i);
    expect(await page.locator('.page-preview h1[data-node-id="name"]').count()).toBe(1);
  });

  it('lists only text and number properties (M3)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const names = await page.locator('.property-section input[name]').evaluateAll((inputs) => inputs.map((input) => input.getAttribute('name')));
    expect(names).toEqual(['text', 'level']);
  });

  it('undoes and redoes an edit (M5)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.fill('Someone Else');
    const heading = page.locator('.page-preview [data-node-id="name"]');
    await expect.poll(() => heading.textContent()).toBe('Someone Else');

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => heading.textContent()).toBe('Avery Stone');
    expect(await input.inputValue()).toBe('Avery Stone');

    await page.getByRole('button', { name: 'Redo' }).click();
    await expect.poll(() => heading.textContent()).toBe('Someone Else');
  });

  it('asks before Import replaces the document, and the import can be undone (M5)', async () => {
    await page.getByRole('button', { name: 'Import' }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    await dialog.locator('textarea').fill(emptySiteJson());
    await dialog.getByRole('button', { name: 'Import' }).click();
    // The first press only warns.
    expect(await dialog.getByRole('alert').textContent()).toMatch(/replaces the current document/i);
    expect(await page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);

    await dialog.getByRole('button', { name: 'Replace document' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    await expect.poll(() => page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(0);

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);
  });

  it('says why a pasted document cannot be imported (M2)', async () => {
    await page.getByRole('button', { name: 'Import' }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    const textarea = dialog.locator('textarea');
    const importButton = dialog.getByRole('button', { name: 'Import' });

    await textarea.fill('{ not json');
    await importButton.click();
    expect(await dialog.getByRole('alert').textContent()).toBe('Nothing was imported: this is not valid JSON.');

    const { nodes: _nodes, ...withoutNodes } = createEmptyDocument();
    await textarea.fill(JSON.stringify(withoutNodes));
    await importButton.click();
    expect(await dialog.getByRole('alert').textContent()).toMatch(/^Nothing was imported: nodes is required\./);
    expect(await page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);
  });

  it('saves to localStorage once typing pauses (M4)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.click();
    await input.press('End');
    await page.keyboard.type('!!');
    expect(await page.locator('.status').textContent()).toMatch(/saving/i);
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = await page.evaluate(() => localStorage.getItem('portfolio-builder-document'));
    expect(JSON.parse(stored!).nodes.name.properties.text).toBe('Avery Stone!!');
  });

  it('shows no navigation the published page does not have (M7)', async () => {
    expect(await page.locator('.page-preview nav').count()).toBe(0);
    expect(await page.locator('.page-preview').getByText('Contact').count()).toBe(0);
  });
});

/** A valid document with one empty page. */
function emptySiteJson(): string {
  const doc = createEmptyDocument();
  doc.pages.blank = { id: 'blank', route: '/', title: 'Blank' };
  return JSON.stringify(doc);
}
