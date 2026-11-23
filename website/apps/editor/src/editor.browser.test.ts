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

describe('editor: posts', () => {
  const field = (name: string) => page.locator(`.right-panel [name="${name}"]`);
  const preview = () => page.locator('.content-preview');

  async function newPost() {
    await page.getByRole('button', { name: 'Add post' }).click();
    await field('title').waitFor();
  }

  it('creates a post, writes it with a live preview, and publishes it with a listing page', async () => {
    await newPost();
    await field('title').fill('Hello, world');
    expect(await field('route').inputValue()).toBe('/blog/hello-world');

    const body = page.locator('#content-body');
    await body.fill('Some **bold** text and a [link](/about).\n\n- one\n- two');
    await expect.poll(() => preview().locator('.pb-body strong').textContent()).toBe('bold');
    expect(await preview().locator('h1').textContent()).toBe('Hello, world');
    expect(await preview().locator('.pb-draft').count()).toBe(1);
    // The sidebar lists it as a draft.
    expect(await page.locator('.content-list .page-item.draft').count()).toBe(1);

    // A draft is not published...
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    let files = await page.getByTestId('publish-files').locator('li').allTextContents();
    expect(files).toContain('blog/index.html');
    expect(files).not.toContain('blog/hello-world/index.html');
    await page.getByRole('button', { name: 'Close' }).first().click();

    // ...until it is marked published.
    await field('published').check();
    await expect.poll(() => preview().locator('time').count()).toBe(1);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    files = await page.getByTestId('publish-files').locator('li').allTextContents();
    expect(files).toEqual(expect.arrayContaining(['blog/index.html', 'blog/hello-world/index.html', 'index.html']));
  });

  it('previews the listing page and lets its route be changed', async () => {
    await newPost();
    await field('published').check();
    await page.locator('.listing-item').first().click();
    await expect.poll(() => preview().locator('.pb-listing h1').textContent()).toBe('Blog');
    expect(await preview().locator('.pb-item').count()).toBe(1);
    await field('listing-route').fill('writing');
    await expect.poll(() => field('listing-route').getAttribute('aria-invalid')).toBe('true');
    await field('listing-route').fill('/writing');
    await expect.poll(() => preview().locator('.pb-listing h1').count()).toBe(1);
    expect(await page.locator('.listing-item').first().textContent()).toContain('/writing');
  });

  it('rejects a cover image that is not a full address and says why', async () => {
    await newPost();
    await field('cover-url').fill('/images/cat.png');
    await expect.poll(() => page.getByRole('alert').textContent()).toMatch(/full address starting with https/);
    await field('cover-url').fill('https://images.example/cat.png');
    await field('cover-alt').fill('A cat');
    await expect.poll(() => preview().locator('img.pb-cover').getAttribute('alt')).toBe('A cat');
  });

  it('keeps tags as typed until the field is left, then saves them', async () => {
    await newPost();
    const tags = field('tags');
    await tags.click();
    await page.keyboard.type('design, process,');
    expect(await tags.inputValue()).toBe('design, process,');
    await tags.blur();
    await expect.poll(() => tags.inputValue()).toBe('design, process');
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('portfolio-builder-document')))!);
    expect(stored.schemaVersion).toBe(4);
    expect(stored.content.posts[0].tags).toEqual(['design', 'process']);
  });

  it('deletes a post, and Undo brings it back', async () => {
    await newPost();
    await field('title').fill('Short-lived');
    await page.getByRole('button', { name: 'Delete post' }).click();
    await expect.poll(() => page.locator('.content-list').first().getByText('Short-lived', { exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => page.locator('.content-list').first().getByText('Short-lived', { exact: true }).count()).toBe(1);
  });

  it('goes back to the page canvas when a page is picked', async () => {
    await newPost();
    await page.getByRole('button', { name: /^Home/ }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    expect(await page.locator('#content-body').count()).toBe(0);
    expect(await page.locator('.page-preview [data-node-id="name"]').isVisible()).toBe(true);
  });
});

/** A valid document with one empty page. */
function emptySiteJson(): string {
  const doc = createEmptyDocument();
  doc.pages.blank = { id: 'blank', route: '/', title: 'Blank' };
  return JSON.stringify(doc);
}
