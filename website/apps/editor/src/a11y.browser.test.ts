/**
 * Accessibility checks with axe-core, in Chromium: the editor's main screen, each Inspector panel, the 3D view, the
 * Projects dialog with Recently deleted, the earlier versions dialog and the publish dialog, on the dev server like
 * editor.browser.test.ts; the account, members, domains and history dialogs and the Projects dialog's account
 * sections, with a pb-api of fixtures in the page (test/fake-api.ts); and a published page of the sample portfolio. Each check fails on any WCAG 2.2 A or AA
 * violation axe finds, except the ones EXCLUDED lists with its reason. Needs Chromium, or SKIP_BROWSER=1 to skip.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { addContentItem, createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { publishSite } from '@portfolio-blog/publisher';
import type { AxeResults, ElementContext, Result } from 'axe-core';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';
import { ASSET_SERVER, CUBE, CUBE_ASSET, CUBE_FILE } from '../test/cube';
import { QUOTA_MESSAGE, fakeAccountServer, withApiMeta } from './test/fake-api';
import { makeStarterDocument } from './starter-documents';
import { timelinePage } from './test-documents';

const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** Rules turned off, each with why. A rule listed here is off for every check in this file. */
const EXCLUDED: Record<string, string> = {};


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
    if (skipBrowser) console.warn('\n[a11y.browser.test] SKIPPED: Chromium could not be launched and SKIP_BROWSER=1 is set.\n');
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own, as each browser test file has (see editor.browser.test.ts).
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-a11y-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('a11y.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) {
    if (skipBrowser) return context.skip();
    throw new Error(
      'Chromium could not be launched, so the accessibility checks cannot run. Install it with '
      + '`pnpm exec playwright install chromium`, or set SKIP_BROWSER=1 to skip them.\n'
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  page = await (await browser.newContext()).newPage();
  await startCoverage(page);
  await page.route(`${ASSET_SERVER}/**`, (route) => route.request().url().endsWith(`/files/${CUBE_FILE}`)
    ? route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'model/gltf-binary', body: CUBE })
    : route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'not found' }));
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
  await page?.context().close();
});

/** One line per violation: the rule, its impact, and the first few elements with what to fix. */
function describeViolations(violations: Result[]): string {
  return violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(' ')}: ${n.failureSummary?.replaceAll('\n', ' ')}`).join('\n')}`).join('\n');
}

/** Runs axe on `target` (the whole page by default) of `on`, and expects no violations. */
async function expectAccessible(on: Page, target: ElementContext = { exclude: [] }): Promise<void> {
  if (!(await on.evaluate(() => 'axe' in window))) await on.addScriptTag({ content: AXE_SOURCE });
  const rules = Object.fromEntries(Object.keys(EXCLUDED).map((id) => [id, { enabled: false }]));
  // The canvas is the user's page in a frame; the published page is checked on its own below.
  const options = { runOnly: { type: 'tag', values: TAGS }, rules, iframes: false };
  const results = (await on.evaluate(
    ([context, runOptions]) => (window as unknown as { axe: { run(c: unknown, o: unknown): Promise<unknown> } }).axe.run(context, runOptions),
    [target as unknown, options as unknown],
  )) as AxeResults;
  expect(describeViolations(results.violations)).toBe('');
}

const canvas = () => page.frameLocator('iframe[title="Page canvas"]');

/** Imports `doc` as a new project. */
async function importDocument(doc: SiteDocument) {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const importer = page.getByRole('dialog', { name: 'Import document' });
  await importer.locator('textarea').fill(JSON.stringify(doc));
  await importer.getByRole('button', { name: 'Import as new project' }).click();
}

describe('accessibility (axe)', () => {
  it('the main screen', async () => {
    await expectAccessible(page);
  });

  it('the Inspector with a text element selected: content, layout, style and animation', async () => {
    await canvas().locator('[data-node-id="name"]').click();
    await page.locator('.style-section').waitFor();
    await expectAccessible(page);
  });

  it('the Timeline dock, open with a row\'s keyframes shown and a keyframe selected', async () => {
    await importDocument(timelinePage());
    await canvas().locator('[data-node-id="hero"]').click();
    await page.getByRole('button', { name: 'Open timeline' }).click();
    const dock = page.getByRole('region', { name: 'Motion timeline' });
    await dock.getByRole('button', { name: 'Keyframes of Hero, rise' }).click();
    await dock.getByRole('slider', { name: 'Keyframe of Hero' }).first().focus();
    await dock.locator('.timeline-keyframe input').first().waitFor();
    await dock.locator('.timeline-help summary').click();
    await expectAccessible(page);
  });

  it('the locked content dialog: setting up, playing the line, the locked block selected, and unlocking it to edit', async () => {
    await page.getByRole('button', { name: '+ locked content' }).click();
    const adding = page.getByRole('dialog', { name: 'Add locked content' });
    await adding.getByRole('button', { name: 'Start playing' }).waitFor();
    await expectAccessible(page, 'dialog[open]');
    await adding.getByLabel(/^Label/).fill('Locked');
    // Closing with that typed asks first.
    await page.keyboard.press('Escape');
    await adding.getByRole('alert').waitFor();
    await expectAccessible(page, 'dialog[open]');
    await adding.getByRole('button', { name: 'Keep editing' }).click();
    await adding.getByRole('button', { name: 'Start playing' }).click();
    await adding.getByRole('grid').getByRole('button', { name: /^e2,/ }).click();
    await expectAccessible(page, 'dialog[open]');
    await adding.getByRole('grid').getByRole('button', { name: /^e4,/ }).click();
    await adding.getByLabel('Locked content').fill('# Locked\n\nText.');
    await adding.getByRole('button', { name: 'Lock', exact: true }).click();
    await adding.getByRole('heading', { name: 'Locked', exact: true }).waitFor();
    await expectAccessible(page, 'dialog[open]');
    await adding.getByRole('button', { name: 'Done' }).click();
    await adding.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    await expectAccessible(page);
    const editing = page.getByRole('dialog', { name: 'Edit locked content' });
    await editing.locator('.pb-lock-board').waitFor();
    await expectAccessible(page, 'dialog[open]');
  });

  it('the Inspector with a page selected', async () => {
    await page.locator('.page-item', { hasText: 'Home' }).first().click();
    await page.getByRole('button', { name: 'Delete page' }).waitFor();
    await expectAccessible(page);
  });

  it('the page and post lists with an item selected, a draft among them', async () => {
    // The selected item's route and the draft marker are small text on the selected background; the Home page's
    // route, "/", is punctuation, which axe does not check, so another page and a post are selected here.
    const doc = createEmptyDocument();
    doc.pages.home = { id: 'home', route: '/', title: 'Home' };
    doc.pages.work = { id: 'work', route: '/work', title: 'Work' };
    await importDocument(addContentItem(doc, 'posts', { title: 'A draft post' }).document);
    await page.locator('.page-item', { hasText: 'Work' }).click();
    await page.locator('.page-item.active', { hasText: '/work' }).waitFor();
    await expectAccessible(page);

    await page.locator('nav[aria-label="Posts"] .page-item.draft', { hasText: 'A draft post' }).click();
    await page.locator('nav[aria-label="Posts"] .page-item.draft.active').waitFor();
    await expectAccessible(page);
  });

  it('the Theme tab', async () => {
    await page.getByRole('tab', { name: 'Theme' }).click();
    await page.getByRole('tabpanel').waitFor();
    await expectAccessible(page);
  });

  it('the Site tab, with a custom footer and a note about a link that goes nowhere', async () => {
    const doc = makeStarterDocument();
    doc.nodes.card = { id: 'card', type: 'container', parentId: null, properties: { label: 'Footer card' } };
    doc.site = { name: 'Studio', nav: [{ label: 'Home', page: 'home' }, { label: 'Gone', page: 'gone' }], header: {}, footer: { component: 'card' } };
    await importDocument(doc);
    await page.getByRole('tab', { name: 'Site' }).click();
    await page.getByText('“Gone” no longer exists; this link is left out.').waitFor();
    expect(await page.getByRole('combobox', { name: 'Component' }).inputValue()).toBe('card');
    await expectAccessible(page);
  });

  it('the Site tab with a share image and an icon, and the image picker open over it', async () => {
    const doc = makeStarterDocument();
    const image = (id: string, width: number, height: number) => ({ id, type: 'image' as const, url: `${ASSET_SERVER}/files/${id}.png`, mimeType: 'image/png', width, height, metadata: { originalName: `${id}.png` } });
    doc.assets.share = image('share', 1200, 630);
    doc.assets.icon = image('icon', 16, 16);
    doc.site = { ...doc.site, description: 'A portfolio.', image: 'share', favicon: 'icon' };
    await importDocument(doc);
    await page.getByRole('tab', { name: 'Site' }).click();
    // The icon is too small, which the tab notes.
    await page.getByText('The icon is 16×16 px', { exact: false }).waitFor();
    expect(await page.getByRole('group', { name: 'Favicon' }).getByText('icon.png · 16×16').count()).toBe(1);
    await expectAccessible(page);

    await page.getByRole('group', { name: 'Share image' }).getByRole('button', { name: 'Choose…' }).click();
    const picker = page.getByRole('dialog', { name: 'Share image' });
    await picker.getByRole('group', { name: 'Images in this site' }).waitFor();
    expect(await picker.getByRole('radio', { name: /share\.png/ }).isChecked()).toBe(true);
    await expectAccessible(page);
  });

  it('a post with an image without alt text, and a cover marked decorative', async () => {
    const doc = makeStarterDocument();
    doc.assets.fern = { id: 'fern', type: 'image', url: `${ASSET_SERVER}/files/fern.png`, mimeType: 'image/png', width: 800, height: 600 };
    await importDocument(addContentItem(doc, 'posts', {
      title: 'Ferns',
      body: 'A fern: ![](asset:fern)',
      coverImage: { assetId: 'fern', alt: '', decorative: true },
    }).document);
    await page.locator('nav[aria-label="Posts"] .page-item', { hasText: 'Ferns' }).click();
    await page.getByTestId('body-alt-notes').getByText('Image 1 (asset:fern) has no alt text; describe it.').waitFor();
    expect(await page.locator('.right-panel [name="cover-decorative"]').isChecked()).toBe(true);
    await expectAccessible(page);
  });

  it('the vector panel', async () => {
    await page.getByRole('button', { name: '+ vector' }).click();
    await page.locator('.vector-panel').waitFor();
    await expectAccessible(page);
  });

  it('the image panel', async () => {
    await page.getByRole('button', { name: '+ image' }).click();
    await page.getByText('Upload image…').waitFor();
    await expectAccessible(page);
  });

  it('the 3D scene panel and the 3D view', async () => {
    const doc = createEmptyDocument();
    doc.pages.home = { id: 'home', route: '/', title: 'Home' };
    doc.nodes.cube = {
      id: 'cube', type: 'model3d', parentId: 'home', order: 0,
      layout: [{ breakpoint: 'base', x: 40, y: 40, width: 400, height: 300 }],
      properties: { sceneId: 'cube-scene', label: 'Cube' },
    };
    doc.assets[CUBE_ASSET.id] = CUBE_ASSET;
    doc.scenes['cube-scene'] = {
      id: 'cube-scene', modelAssetId: CUBE_ASSET.id, camera: { type: 'perspective' },
      hotspots: [{ id: 'front', type: 'info', label: 'Front', description: 'The front face.', position: [0, 0, 1], normal: [0, 0, 1] }],
    };
    await importDocument(doc);
    await canvas().locator('[data-node-id="cube"]').click();
    await page.locator('.scene-panel').waitFor();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Open 3D view…' }).click();
    const dialog = page.getByRole('dialog', { name: /^3D view/ });
    await dialog.locator('.scene-stage[data-scene-camera]').waitFor({ timeout: 20_000 });
    await expectAccessible(page, '.scene-dialog');
  });

  it('the Projects dialog with a project in Recently deleted', async () => {
    const projects = page.getByRole('button', { name: /^Projects/ });
    const dialog = page.getByRole('dialog', { name: 'Projects' });
    await projects.click();
    await dialog.getByRole('button', { name: 'New blank project' }).click();
    await projects.click();
    await dialog.locator('summary', { hasText: 'Recently deleted' }).waitFor();
    await dialog.locator('.project-row', { hasText: 'Untitled project' }).getByRole('button', { name: 'Delete' }).click();
    await dialog.locator('summary', { hasText: 'Recently deleted' }).click();
    await dialog.getByRole('button', { name: 'Restore Untitled project' }).waitFor();
    await expectAccessible(page, '.projects-modal');
  });

  it('the earlier versions dialog with two versions', async () => {
    await page.addInitScript(() => { (globalThis as { __pbVersionIntervalMs?: number }).__pbVersionIntervalMs = 0; });
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    for (const text of ['First', 'Second']) {
      await page.locator('.property-section input[name="text"]').fill(text);
      await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    }
    const history = page.getByRole('dialog', { name: 'Earlier versions of My site' });
    // Each version is kept a moment after its save, so the dialog is opened again until it lists both.
    await expect.poll(async () => {
      await page.getByRole('button', { name: 'History', exact: true }).click();
      await history.locator('.account-row, .account-note').first().waitFor();
      const shown = await history.locator('.account-row').count();
      if (shown < 2) await page.keyboard.press('Escape');
      return shown;
    }).toBe(2);
    await expectAccessible(page, 'dialog[open]');
  });

  it('the publish dialog', async () => {
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByTestId('publish-files').locator('li').first().waitFor();
    await expectAccessible(page);
  });

  it('a published page of the sample portfolio', async () => {
    const result = publishSite(makeStarterDocument());
    expect(result.errors).toEqual([]);
    const html = result.files.find((file) => file.path === 'index.html')!.content as string;
    // With the sample's site header (its skip link and navigation) and footer.
    expect(html).toContain('<a class="pb-skip" href="#pb-main">');
    expect(html).toContain('<footer class="pb-site-footer"');
    const site = await page.context().newPage();
    await site.route('http://published.test/', (route) => route.fulfill({ body: html, contentType: 'text/html' }));
    await site.goto('http://published.test/');
    await expectAccessible(site);
  });
});

describe('accessibility (axe) with an account server', () => {
  let server: { unhandled: string[]; requests: string[] };
  const dialog = () => page.locator('dialog[open]');
  /** Opens the account dialog, once its sites are listed. */
  async function openAccount() {
    await page.getByRole('button', { name: 'Account: Avery' }).click();
    await page.getByRole('button', { name: 'Account…' }).click();
    await dialog().getByRole('button', { name: 'Members… of team-notes' }).waitFor();
  }

  beforeEach(async () => {
    server = await fakeAccountServer(page);
    await withApiMeta(page, url);
    await page.goto(url);
    await page.getByRole('button', { name: 'Account: Avery' }).waitFor();
  });

  afterEach(() => {
    expect(server.unhandled).toEqual([]);
  });

  it('the account dialog, with its passkeys, sessions, sites and tokens', async () => {
    await openAccount();
    await dialog().getByText('CI deploys').waitFor();
    await expectAccessible(page, 'dialog[open]');
  });

  it('the members dialog as the site’s only owner, waiting for a second press to remove a member', async () => {
    await openAccount();
    await dialog().getByRole('button', { name: 'Members… of avery-blog' }).click();
    await dialog().getByRole('button', { name: 'Remove bob' }).click();
    await dialog().getByRole('button', { name: 'Yes, remove: bob' }).waitFor();
    expect(await dialog().getByRole('combobox', { name: 'Role of avery' }).isDisabled()).toBe(true);
    await expectAccessible(page, 'dialog[open]');
  });

  it('the members dialog as an editor, waiting for a second press to leave', async () => {
    await openAccount();
    await dialog().getByRole('button', { name: 'Members… of team-notes' }).click();
    await dialog().getByRole('button', { name: 'Leave site team-notes' }).click();
    await dialog().getByText('You will no longer see the projects others keep in this site.').waitFor();
    await expectAccessible(page, 'dialog[open]');
  });

  it('the domains dialog, with a verified domain and one waiting for its record', async () => {
    await openAccount();
    await dialog().getByRole('button', { name: 'Domains… of avery-blog' }).click();
    await dialog().locator('li[data-domain="example.org"]').waitFor();
    await expectAccessible(page, 'dialog[open]');
  });

  it('the Projects dialog with the account’s projects, and Recently deleted open on the account’s deleted ones', async () => {
    await page.getByRole('button', { name: /^Projects/ }).click();
    const projects = page.locator('.projects-modal');
    await projects.getByRole('button', { name: 'Delete from account Studio' }).click();
    await projects.locator('summary', { hasText: 'Recently deleted' }).click();
    await projects.getByRole('button', { name: 'Restore Old portfolio to your account' }).waitFor();
    await projects.getByText('Nothing was deleted on this device in the last 30 days.').waitFor();
    await expectAccessible(page, '.projects-modal');
  });

  it('Recently deleted with a restore the account’s project limit refuses, which stays said', async () => {
    await page.getByRole('button', { name: /^Projects/ }).click();
    const projects = page.locator('.projects-modal');
    await projects.locator('summary', { hasText: 'Recently deleted' }).click();
    const restore = projects.getByRole('button', { name: 'Restore Old portfolio to your account' });
    const reads = () => server.requests.filter((key) => key === 'GET /projects/deleted').length;
    await restore.waitFor();
    const before = reads();
    await restore.click();
    // The list is read again after the refusal, and keeps the project; the refusal stays said.
    await expect.poll(reads).toBeGreaterThan(before);
    await restore.waitFor();
    expect(await projects.getByRole('alert').textContent()).toBe(QUOTA_MESSAGE);
    await expectAccessible(page, '.projects-modal');
  });

  it('Recently deleted where the browser gives no IndexedDB: the account’s deleted ones, and nothing of this device’s', async () => {
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
    await page.reload();
    await page.getByRole('button', { name: /^Projects/ }).click();
    const projects = page.locator('.projects-modal');
    await projects.locator('summary', { hasText: 'Recently deleted' }).click();
    await projects.getByRole('button', { name: 'Restore Old portfolio to your account' }).waitFor();
    expect(await projects.getByRole('heading', { name: 'Deleted on this device' }).count()).toBe(0);
    await expectAccessible(page, '.projects-modal');
  });

  it('the account history dialog of a project opened from the account', async () => {
    await page.getByRole('button', { name: /^Projects/ }).click();
    await page.locator('.remote-projects').getByRole('button', { name: 'Open Studio from your account' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toContain('Synced');
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await dialog().locator('.history-list li').nth(1).waitFor();
    await expectAccessible(page, 'dialog[open]');
  });
});
