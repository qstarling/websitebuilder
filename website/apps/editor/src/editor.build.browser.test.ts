/**
 * The production build in a real browser: the code split out of the first chunk (the layout solver,
 * the Theme editor, the Publish dialog) still loads, and only when it is needed. editor.browser.test.ts
 * drives the dev server, which serves every module on its own and so cannot catch a broken chunk.
 * Like that test, it needs Chromium, or SKIP_BROWSER=1 to skip.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser | undefined;
let server: PreviewServer | undefined;
let outDir = '';

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
  }
  outDir = await mkdtemp(join(tmpdir(), 'editor-build-'));
  const config = { root, configFile: join(root, 'vite.config.ts'), logLevel: 'error' as const };
  await build({ ...config, build: { outDir, emptyOutDir: true } });
  server = await preview({ ...config, build: { outDir }, preview: { port: 0, host: '127.0.0.1' } });
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

describe('editor build', () => {
  it('loads the solver after starting, and the Theme editor and Publish dialog when opened', async (context) => {
    if (!browser) return context.skip();
    const page = await (await browser.newContext()).newPage();
    const scripts: string[] = [];
    const errors: string[] = [];
    page.on('request', (request) => { if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname); });
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    const loaded = (name: string) => scripts.some((path) => path.startsWith(`/assets/${name}-`));

    await page.goto(server!.resolvedUrls!.local[0]!);
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    await expect.poll(() => loaded('layout-solver')).toBe(true);
    expect(loaded('ThemeEditor') || loaded('PublishDialog')).toBe(false);

    // Elements can be pinned only once the solver has placed them.
    await page.frameLocator('iframe[title="Page canvas"]').locator('[data-node-id="name"]').click();
    await page.getByRole('button', { name: 'Position freely' }).click();
    await page.locator('.layout-section input[type="number"]').first().waitFor();

    await page.getByRole('tab', { name: 'Theme' }).click();
    await page.locator('input[name="token-fontFamily-serif"]').waitFor();
    expect(loaded('ThemeEditor')).toBe(true);

    await page.getByRole('button', { name: 'Publish' }).click();
    await page.getByRole('dialog', { name: 'Publish report' }).waitFor();
    expect(loaded('PublishDialog')).toBe(true);
    expect(errors).toEqual([]);
    await page.context().close();
  });
});
