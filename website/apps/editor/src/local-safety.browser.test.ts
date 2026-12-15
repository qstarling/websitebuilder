/**
 * Earlier versions and Recently deleted, which keep their data in the device's IndexedDB, in a real browser on the dev
 * server like editor.browser.test.ts. It runs on every engine: Chromium by default, or the one PB_BROWSER names
 * (`firefox`, `webkit`), as CI's browser matrix runs it. Without the browser every test fails, saying how to install
 * it, unless SKIP_BROWSER=1 is set.
 */
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';

const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;

beforeAll(async () => {
  if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
  try {
    browser = await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (process.env.SKIP_BROWSER === '1') console.warn(`\n[local-safety.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own, as each browser test file has (see editor.browser.test.ts).
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-local-safety-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('local-safety.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) {
    if (process.env.SKIP_BROWSER === '1') return context.skip();
    throw new Error(
      `${engine} could not be launched, so the local safety browser tests cannot run. Install it with `
      + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  page = await (await browser.newContext()).newPage();
  await startCoverage(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
  await page?.context().close();
});

const canvas = () => page.frameLocator('iframe[title="Page canvas"]');
const projectsButton = () => page.getByRole('button', { name: /^Projects/ });
const projectsDialog = () => page.getByRole('dialog', { name: 'Projects' });
const projectRows = () => projectsDialog().locator('.project-row');
const saved = () => expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
const focusedText = () => page.evaluate(() => document.activeElement?.closest('[data-project-id], summary')?.textContent ?? null);
const revisionOf = (name: string) => page.evaluate((wanted) => {
  const index = JSON.parse(localStorage.getItem('portfolio-builder-projects')!) as { projects: { name: string; revision: number }[] };
  return index.projects.find((meta) => meta.name === wanted)?.revision;
}, name);

describe('earlier versions and Recently deleted', () => {
  it('deletes with one press into Recently deleted, where Undo or Restore brings a project back as it was, even after a reload', async () => {
    await projectsButton().click();
    await projectsDialog().getByRole('button', { name: 'New blank project' }).click();
    await page.getByRole('button', { name: '+ heading' }).click();
    await saved();
    const revision = await revisionOf('Untitled project');
    expect(revision).toBeGreaterThan(1);

    // Deleting the open project opens the other; focus goes to Recently deleted, where it went. Until the device's
    // IndexedDB has opened, deleting asks twice, so the press waits for Recently deleted.
    await projectsButton().click();
    await projectsDialog().locator('summary', { hasText: 'Recently deleted' }).waitFor();
    const untitled = () => projectRows().filter({ hasText: 'Untitled project' });
    await untitled().getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => projectRows().count()).toBe(1);
    await expect.poll(focusedText).toBe('Recently deleted');
    expect(await page.title()).toBe('My site · Portfolio Builder');

    // Undo puts it back, says so in the status region, and focuses its row.
    await page.getByRole('button', { name: 'Undo: Moved Untitled project to Recently deleted.' }).click();
    await expect.poll(() => projectRows().count()).toBe(2);
    await page.getByRole('status').getByText('Restored Untitled project.').waitFor();
    await expect.poll(focusedText).toMatch(/^Untitled project/);

    // Deleted again, it is still there after a reload, with when it goes for good; Restore keeps its name and revision.
    await untitled().getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => projectRows().count()).toBe(1);
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    await projectsButton().click();
    await projectsDialog().locator('summary', { hasText: 'Recently deleted' }).click();
    const entry = projectsDialog().locator('.deleted-row', { hasText: 'Untitled project' });
    await expect.poll(() => entry.locator('small').textContent()).toMatch(/^Deleted just now · removed for good on \S/);
    await entry.getByRole('button', { name: 'Restore Untitled project' }).click();
    await expect.poll(() => projectRows().count()).toBe(2);
    expect(await revisionOf('Untitled project')).toBe(revision);
    await expect.poll(focusedText).toMatch(/^Untitled project/);
    await expect.poll(() => projectsDialog().locator('.deleted-row').count()).toBe(0);
  });

  it('keeps earlier versions of a project not being synced; restoring one is an edit Undo takes back, and they last across a reload', async () => {
    // Linked to an account, but with no account server here, so it is not being synced.
    await page.evaluate(() => {
      const key = 'portfolio-builder-projects';
      const index = JSON.parse(localStorage.getItem(key)!) as { projects: Record<string, unknown>[] };
      index.projects[0]!.remote = { userId: 'u', projectId: 'p', configuration: 'main', head: 'r', syncedLocalRevision: 1 };
      localStorage.setItem(key, JSON.stringify(index));
    });
    await page.addInitScript(() => { (globalThis as { __pbVersionIntervalMs?: number }).__pbVersionIntervalMs = 0; });
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    for (const text of ['First', 'Second']) {
      await page.locator('.property-section input[name="text"]').fill(text);
      await saved();
    }
    const history = page.getByRole('dialog', { name: 'Earlier versions of My site' });
    const restoreButtons = history.getByRole('button', { name: /^Restore the version from / });
    /** Opens the dialog (from the keyboard, which focuses History on every engine) once it lists `count` versions. */
    async function openHistory(count: number) {
      await expect.poll(async () => {
        await page.getByRole('button', { name: 'History', exact: true }).press('Enter');
        await history.locator('.account-row, .account-note').first().waitFor();
        const shown = await restoreButtons.count();
        if (shown < count) await page.keyboard.press('Escape');
        return shown;
      }).toBeGreaterThanOrEqual(count);
    }
    await openHistory(2);

    // The older one, restored: the dialog closes, saying so, and focus goes back to History.
    await restoreButtons.nth(1).click();
    await expect.poll(() => history.count()).toBe(0);
    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('First');
    await page.getByRole('status').getByText(/^Restored the version from /).waitFor();
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('History');
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('Second');

    // Kept across a reload, and one opens as a separate project.
    await saved();
    await page.reload();
    await page.getByRole('button', { name: 'Second' }).waitFor();
    await openHistory(2);
    await history.getByRole('button', { name: /^Open as a copy: / }).last().click();
    await expect.poll(() => page.title()).toMatch(/^My site \(.+\) · Portfolio Builder$/);
  });

  it('asks twice before deleting for good, and keeps no versions, where the browser gives no IndexedDB', async () => {
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
    await page.reload();
    await page.getByRole('button', { name: 'History', exact: true }).click();
    const history = page.getByRole('dialog', { name: 'Earlier versions of My site' });
    await history.getByText('Earlier versions are not kept in this browser', { exact: false }).waitFor();
    await page.keyboard.press('Escape');

    await projectsButton().click();
    await projectsDialog().getByRole('button', { name: 'New blank project' }).click();
    await projectsButton().click();
    const row = projectRows().filter({ hasText: 'My site' });
    await row.getByRole('button', { name: 'Delete' }).click();
    await row.getByRole('button', { name: 'Delete project' }).waitFor();
    expect(await projectRows().count()).toBe(2);
    expect(await projectsDialog().getByText('Recently deleted').count()).toBe(0);
    await row.getByRole('button', { name: 'Delete project' }).click();
    await expect.poll(() => projectRows().count()).toBe(1);
  });
});
