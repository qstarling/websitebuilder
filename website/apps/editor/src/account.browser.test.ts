/**
 * The editor with a real account server: pb-api, built from website/services/platform and run on SQLite in a
 * temporary folder, behind the Vite dev server's /api proxy (PB_API_URL, which also writes the page's pb-api meta).
 * Passkeys come from Chromium's virtual authenticator (the DevTools protocol's WebAuthn domain), so no person or
 * device is needed. It covers creating an account, uploading and syncing a project, a second browser's conflict
 * with the account's newer version, configurations and history, the account's sites, their members and their custom
 * domains (verified against a DNS stub pb-api asks, test/dns-stub.ts), deleting a project from the account and
 * restoring it, and signing out.
 *
 * It needs Go to build pb-api: without Go it skips, saying so, unless PB_REQUIRE_GO=1 (as in CI's verify job,
 * which installs Go for it) makes that a failure. Like the other browser tests it needs Chromium, or
 * SKIP_BROWSER=1 to skip.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markSkipped, startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';
import { startDnsStub, type DnsStub } from '../test/dns-stub';
import { axeViolations } from './test/axe';
import { throttle } from './test/browser-throttle';

const platformDir = fileURLToPath(new URL('../../../services/platform', import.meta.url));
let browser: Browser | undefined;
let server: ViteDevServer | undefined;
let api: ChildProcess | undefined;
/** The DNS server pb-api asks for domains' TXT records. */
let dns: DnsStub | undefined;
let workDir = '';
let url = '';
/** Why the suite cannot run here, shown as each test skips. */
let unavailable: string | null = null;
const apiLog: string[] = [];

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Waits until pb-api answers its health check. */
async function waitForApi(apiUrl: string) {
  for (let tries = 0; tries < 200; tries++) {
    if (api?.exitCode !== null) throw new Error(`pb-api exited:\n${apiLog.join('')}`);
    try {
      if ((await fetch(`${apiUrl}/healthz`)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`pb-api did not start:\n${apiLog.join('')}`);
}

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
  }
  try {
    await promisify(execFile)('go', ['version']);
  } catch {
    // CI sets PB_REQUIRE_GO: there a missing Go is a broken job, not a reason to skip.
    if (process.env.PB_REQUIRE_GO === '1') throw new Error('Go is not installed, and PB_REQUIRE_GO=1 needs it to build pb-api.');
    unavailable = 'Go is not installed, so pb-api cannot be built: the account browser tests are skipped.';
    console.warn(`\n[account.browser.test] SKIPPED: ${unavailable}\n`);
    await markSkipped('account.browser', 'Go is not installed, so pb-api cannot be built');
    return;
  }
  workDir = await mkdtemp(join(tmpdir(), 'pb-account-test-'));
  const binary = join(workDir, 'pb-api');
  await promisify(execFile)('go', ['build', '-o', binary, './cmd/pb-api'], { cwd: platformDir });

  const apiPort = await freePort();
  // The editor's origin is localhost, not 127.0.0.1: a passkey's relying party ID must be the page's host.
  process.env.PB_API_URL = `http://127.0.0.1:${apiPort}`;
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-account-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: 'localhost' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!.replace('127.0.0.1', 'localhost');
  const origin = new URL(url).origin;

  dns = await startDnsStub();
  // Sites under localhost, as the editor is: same-site, which only a test allows.
  const sitesUrl = `http://localhost:${await freePort()}`;
  api = spawn(binary, [
    'serve', '-dev', '-migrate', '-addr', `127.0.0.1:${apiPort}`, '-public-url', `http://localhost:${apiPort}`,
    '-rp-id', 'localhost', '-allow-origin', origin, '-signup', 'open', '-log-level', 'warn',
    '-sites-url', sitesUrl, '-allow-same-site-sites', '-dns-resolver', dns.address, '-domain-cname', 'sites.example.net',
  ], {
    env: { ...process.env, PB_API_SECRET: randomBytes(32).toString('hex'), PB_API_DATABASE_URL: `sqlite:${join(workDir, 'pb-api.db')}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
  api.stderr?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
  await waitForApi(`http://127.0.0.1:${apiPort}`);
}, 240_000);

afterAll(async () => {
  await writeCoverage('account.browser');
  await browser?.close();
  await server?.close();
  api?.kill();
  await dns?.close();
  delete process.env.PB_API_URL;
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

interface Device {
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  authenticator: string;
}

/** A browser profile of its own (its own storage and cookies) with a virtual passkey authenticator, opened at `query`. */
async function newDevice(query = ''): Promise<Device> {
  const context = await browser!.newContext();
  const page = await context.newPage();
  await startCoverage(page);
  await throttle(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  // Pushes follow saves after 50 ms rather than 3 s (see platform.tsx), so the tests wait on outcomes, not clocks.
  await context.addInitScript(() => { (globalThis as { __pbSyncDelayMs?: number }).__pbSyncDelayMs = 50; });
  await page.goto(url + query);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
  return { context, page, cdp, authenticator: authenticatorId };
}

async function closeDevice(device: Device) {
  await takeCoverage(device.page);
  await device.context.close();
}

/** The open project's document as this device saved it. */
async function savedDocument(page: Page): Promise<{ nodes: Record<string, { type: string }> }> {
  return page.evaluate(() => {
    const id = localStorage.getItem('portfolio-builder-last-project');
    return JSON.parse(localStorage.getItem(`portfolio-builder-project:${id}`) ?? '{}');
  });
}
const headings = async (page: Page) => Object.values((await savedDocument(page)).nodes).filter((node) => node.type === 'heading').length;
const status = (page: Page) => page.locator('.status').textContent();
const addHeading = (page: Page) => page.getByRole('button', { name: '+ heading' }).click();
const dialog = (page: Page) => page.locator('dialog[open]');
/** Holds the page's requests to `url` until the function it answers is called. */
async function hold(page: Page, url: RegExp): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(url, async (route) => { await held; await route.continue(); });
  return release;
}

/** Makes an account with a passkey on `page`, and turns down what follows: saving its codes, uploading projects. */
async function signUp(page: Page, username: string, displayName: string) {
  await page.getByRole('button', { name: 'Sign in' }).click();
  await dialog(page).getByRole('button', { name: 'Create an account' }).click();
  await dialog(page).getByLabel('Username').fill(username);
  await dialog(page).getByLabel('Display name').fill(displayName);
  await dialog(page).getByRole('button', { name: 'Create account with a passkey' }).click();
  await dialog(page).getByRole('button', { name: 'I have saved them' }).click();
  await dialog(page).getByRole('button', { name: 'Not now' }).click();
  await page.getByRole('button', { name: `Account: ${displayName}` }).waitFor();
}

/** Opens the account dialog, and returns its Sites section. */
async function accountSites(page: Page) {
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('button', { name: 'Account…' }).click();
  return dialog(page).getByRole('region', { name: 'Sites' });
}

let laptop: Device;
let recoveryCodes: string[] = [];
/** The headings in the version the phone left in the account. */
let phoneHeadings = 0;

describe('the editor with an account server', () => {
  it('creates an account with a passkey, and shows its recovery codes once', async (context) => {
    if (!browser) return context.skip();
    if (unavailable) return context.skip(unavailable);
    laptop = await newDevice();
    const { page } = laptop;
    await page.getByRole('button', { name: 'Sign in' }).click();
    await dialog(page).getByRole('button', { name: 'Create an account' }).click();
    await dialog(page).getByLabel('Username').fill('avery');
    await dialog(page).getByLabel('Display name').fill('Avery');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await dialog(page).getByRole('button', { name: 'Create account with a passkey' }).click();
    const codes = dialog(page).getByRole('list', { name: 'Recovery codes' }).locator('li');
    await expect.poll(() => codes.count()).toBe(10);
    expect(await codes.first().textContent()).toMatch(/^[a-z0-9]{4}(-[a-z0-9]{4}){3}$/);
    recoveryCodes = await codes.allTextContents();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    // Escape does not lose them unasked.
    await page.keyboard.press('Escape');
    await dialog(page).getByText('Close without saving them?').waitFor();
    await dialog(page).getByRole('button', { name: 'Back to the codes' }).click();
    await dialog(page).getByRole('button', { name: 'I have saved them' }).click();
    await page.getByRole('button', { name: 'Account: Avery' }).waitFor();
  });

  it('uploads a local project, and syncs each edit', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    // Signing in offers this device's projects.
    const upload = dialog(page);
    await upload.getByRole('heading', { name: 'Upload projects from this device' }).waitFor();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await upload.getByRole('checkbox', { name: /My site/ }).check();
    await upload.getByRole('button', { name: 'Upload 1 project' }).click();
    await expect.poll(() => status(page)).toContain('Synced');
    await upload.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => dialog(page).count()).toBe(0);

    await addHeading(page);
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
  });

  it('gives a second browser the account’s newer version as a conflict, which "Load newer" settles and Undo takes back', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    // The same passkey on a second device, as a synced passkey would be.
    const { credentials } = await laptop.cdp.send('WebAuthn.getCredentials', { authenticatorId: laptop.authenticator });
    const phone = await newDevice();
    for (const credential of credentials) await phone.cdp.send('WebAuthn.addCredential', { authenticatorId: phone.authenticator, credential });
    await phone.page.getByRole('button', { name: 'Sign in' }).click();
    await dialog(phone.page).getByRole('button', { name: 'Sign in with a passkey' }).click();
    // Its own starter project is offered for upload: not now.
    await dialog(phone.page).getByRole('button', { name: 'Not now' }).click();
    await phone.page.getByRole('button', { name: /^Projects:/ }).click();
    const remoteRow = phone.page.locator('.remote-projects li').filter({ hasText: 'My site' });
    await remoteRow.getByText('In your account only').waitFor();
    await remoteRow.getByRole('button', { name: 'Open' }).click();
    await expect.poll(() => status(phone.page)).toContain('Synced');
    const synced = await headings(phone.page);
    expect(synced).toBe(await headings(laptop.page));

    // The laptop sends an edit; then the phone, still on the old head, edits too.
    await addHeading(laptop.page);
    await expect.poll(() => status(laptop.page)).toBe('All changes saved · Synced');
    await phone.page.getByRole('button', { name: '+ text' }).click();
    const conflict = phone.page.locator('.save-conflict');
    await conflict.getByText('Your account has a newer version').waitFor();
    await conflict.getByRole('button', { name: 'Load newer version' }).click();
    await expect.poll(() => headings(phone.page)).toBe(synced + 1);
    expect(await conflict.count()).toBe(0);
    // Undo brings back the phone's own version, which then syncs on top.
    await phone.page.locator('.top-actions').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => headings(phone.page)).toBe(synced);
    await expect.poll(() => status(phone.page)).toBe('All changes saved · Synced');
    phoneHeadings = synced;
    await closeDevice(phone);
  });

  it('makes a dark-theme configuration, and restores main to an older revision through the history', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    // The laptop takes the phone's version (it has nothing unsent) when it next looks.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => headings(page)).toBe(phoneHeadings);
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
    const onMain = phoneHeadings;

    await page.getByRole('button', { name: 'Configuration: main' }).click();
    await page.getByLabel('New configuration').fill('dark-theme');
    await page.getByRole('button', { name: 'Create and switch' }).click();
    await page.getByRole('button', { name: 'Configuration: dark-theme' }).waitFor();
    await addHeading(page);
    await addHeading(page);
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
    expect(await headings(page)).toBe(onMain + 2);

    await page.getByRole('button', { name: 'Configuration: dark-theme' }).click();
    await page.locator('.configuration-list').getByRole('button', { name: 'main', exact: true }).click();
    await page.getByRole('button', { name: 'Configuration: main' }).waitFor();
    await expect.poll(() => headings(page)).toBe(onMain);

    await page.getByRole('button', { name: 'History' }).click();
    const history = dialog(page);
    const rows = history.locator('.history-list li');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    // The oldest revision is the upload.
    const first = rows.last();
    expect(await first.textContent()).toContain('Uploaded');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await first.getByRole('button', { name: /^Restore/ }).click();
    await expect.poll(() => rows.first().textContent()).toContain('Restored');
    // The upload, before either device added its heading.
    await expect.poll(() => headings(page)).toBe(onMain - 1);
    await history.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');

    // A configuration can be renamed, and deleted (after a second press); its revisions stay in the history.
    await page.getByRole('button', { name: 'Configuration: main' }).click();
    const list = page.locator('.configuration-list');
    await list.getByRole('button', { name: 'Rename dark-theme' }).waitFor();
    expect(await axeViolations(page, '.account-bar')).toBe('');
    await list.getByRole('button', { name: 'Rename dark-theme' }).click();
    await list.getByLabel('New name for dark-theme').fill('dark');
    await list.getByRole('button', { name: 'Rename', exact: true }).click();
    await list.getByRole('button', { name: 'Delete dark', exact: true }).click();
    await list.getByRole('button', { name: 'Delete for good: dark' }).click();
    await expect.poll(() => list.getByRole('button', { name: 'dark', exact: true }).count()).toBe(0);
    await page.keyboard.press('Escape');
    await expect.poll(() => list.count()).toBe(0);
  });

  it('shows a pruned revision without its actions, and says why when one was pruned since the list was read', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    // pb-api prunes only autosaves weeks old, so its answers are edited here: once a restore is refused with 410,
    // the history lists the second revision as pruned.
    let pruned = false;
    await page.route(/\/revisions\?/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items: { pruned?: boolean }[] };
      if (pruned && body.items[1]) body.items[1].pruned = true;
      await route.fulfill({ response, json: body });
    });
    await page.route(/\/restore$/, async (route) => {
      pruned = true;
      await route.fulfill({ status: 410, json: { error: { code: 'revision-pruned', message: 'Pruned.' } } });
    });
    await page.getByRole('button', { name: 'History' }).click();
    const history = dialog(page);
    const rows = history.locator('.history-list li');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    await rows.nth(1).getByRole('button', { name: /^Restore/ }).click();
    await expect.poll(() => history.getByRole('alert').textContent()).toContain('was pruned to save space');
    await expect.poll(() => rows.nth(1).textContent()).toContain('Pruned');
    expect(await rows.nth(1).getByRole('button').count()).toBe(0);
    expect(await rows.nth(2).getByRole('button', { name: /^Open as a copy/ }).count()).toBe(1);
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await page.unrouteAll();
    await history.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
  });

  it('opens an old revision as a separate copy on this device', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: 'History' }).click();
    const rows = dialog(page).locator('.history-list li');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    await rows.nth(1).getByRole('button', { name: /^Open as a copy/ }).click();
    await expect.poll(() => dialog(page).count()).toBe(0);
    await expect.poll(() => status(page)).toBe('All changes saved · On this device only');
    expect(await page.getByRole('button', { name: /^Projects: My site \(/ }).count()).toBe(1);
    // The copy is in no account: its row offers Upload.
    await page.getByRole('button', { name: /^Projects:/ }).click();
    const projects = page.locator('.projects-modal');
    await projects.getByText('On this device', { exact: true }).waitFor();
    await projects.getByRole('button', { name: /^Upload My site \(/ }).click();
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
    await projects.getByRole('button', { name: 'Close' }).click();
  });

  it('signs in with a recovery code on a new device, which adds a passkey; the account dialog manages passkeys and sessions', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const tablet = await newDevice();
    const { page } = tablet;
    await page.getByRole('button', { name: 'Sign in' }).click();
    await dialog(page).getByRole('button', { name: /Use a recovery code/ }).click();
    await dialog(page).getByLabel('Username').fill('avery');
    await dialog(page).getByLabel('Recovery code').fill(recoveryCodes[0]!);
    await dialog(page).getByRole('button', { name: 'Use recovery code' }).click();
    const account = dialog(page);
    await account.getByText('You signed in with a recovery code').waitFor();
    await page.locator('button.account-warning').waitFor();
    await account.getByLabel('New passkey’s name').fill('Tablet');
    await account.getByRole('button', { name: 'Add a passkey' }).click();
    await account.getByText('Tablet', { exact: true }).waitFor();
    // A recovery session cannot rename passkeys.
    expect(await account.getByRole('button', { name: /^Rename/ }).count()).toBe(0);
    // The recovery session gives way to a full one, signed in with the new passkey.
    await account.getByText('Passkey added.').waitFor();
    await account.getByRole('button', { name: 'Sign in with your new passkey' }).click();
    await dialog(page).getByRole('button', { name: 'Not now' }).click();
    await page.getByRole('button', { name: 'Account: Avery' }).waitFor();
    expect(await page.locator('button.account-warning').count()).toBe(0);
    await page.getByRole('button', { name: 'Account: Avery' }).click();
    await page.getByRole('button', { name: 'Account…' }).click();
    await dialog(page).getByRole('button', { name: 'Make new recovery codes' }).click();
    await expect.poll(() => dialog(page).getByRole('list', { name: 'Recovery codes' }).locator('li').count()).toBe(10);
    await dialog(page).getByRole('button', { name: 'I have saved them' }).click();
    await closeDevice(tablet);

    // On the laptop, a full session: its sessions, and its passkeys, of which the last cannot go.
    const laptopPage = laptop.page;
    await laptopPage.getByRole('button', { name: 'Account: Avery' }).click();
    await laptopPage.getByRole('button', { name: 'Account…' }).click();
    const settings = dialog(laptopPage);
    await settings.getByText('This browser').waitFor();
    expect(await axeViolations(laptopPage, 'dialog[open]')).toBe('');
    await settings.getByRole('button', { name: 'Rename Tablet' }).click();
    await settings.getByLabel('Passkey name').fill('Tablet 2');
    await settings.getByRole('button', { name: 'Save' }).click();
    await settings.getByText('Tablet 2', { exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Sign out all other sessions' }).click();
    await expect.poll(() => settings.locator('section', { hasText: 'Signed-in sessions' }).locator('li').count()).toBe(1);
    await settings.getByRole('button', { name: 'Delete Tablet 2' }).click();
    await settings.getByRole('button', { name: 'Delete for good: Tablet 2' }).click();
    await expect.poll(() => settings.getByText('Tablet 2', { exact: true }).count()).toBe(0);
    await settings.getByRole('button', { name: /^Delete / }).click();
    await settings.getByRole('button', { name: /^Delete for good: / }).click();
    await settings.getByRole('alert').getByText('only passkey').waitFor();
    await laptopPage.keyboard.press('Escape');
    await expect.poll(() => dialog(laptopPage).count()).toBe(0);
  });

  it('creates a site from the publish dialog, and says why a taken name is refused', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const modal = page.locator('.modal');
    await modal.getByText('Host', { exact: true }).click();
    await modal.getByText('Your account has no sites yet').waitFor();
    const name = modal.getByLabel('New site name');
    // It starts from the project's name.
    expect(await name.inputValue()).toMatch(/^my-site/);
    await name.fill('Avery Blog');
    expect(await name.getAttribute('aria-invalid')).toBe('true');
    await name.fill('avery-blog');
    expect(await axeViolations(page, '.modal')).toBe('');
    await modal.getByRole('button', { name: 'Create site' }).click();
    const site = modal.locator('select[name="site-name"]');
    await expect.poll(() => site.inputValue()).toBe('avery-blog');
    // The form is gone, so focus moves to the site it made rather than being lost.
    expect(await site.evaluate((element) => element === document.activeElement)).toBe(true);

    // Another site of the same name is refused, in pb-api's words.
    await modal.getByText('New site…').click();
    // An empty name is required, and marked invalid once it is refused.
    const newName = modal.getByLabel('New site name');
    expect(await newName.evaluate((element: HTMLInputElement) => [element.required, element.getAttribute('aria-invalid')])).toEqual([true, 'false']);
    await modal.getByRole('button', { name: 'Create site' }).click();
    expect(await newName.getAttribute('aria-invalid')).toBe('true');
    await newName.fill('avery-blog');
    await modal.getByRole('button', { name: 'Create site' }).click();
    await modal.getByRole('alert').getByText('A site with that name exists.').waitFor();
    expect(await axeViolations(page, '.modal')).toBe('');
    expect(await site.inputValue()).toBe('avery-blog');
    await modal.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect.poll(() => modal.count()).toBe(0);
  });

  it('makes an API token, shown once and never stored, and revokes it', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: 'Account: Avery' }).click();
    await page.getByRole('button', { name: 'Account…' }).click();
    const settings = dialog(page);
    await settings.getByRole('button', { name: 'Make a token…' }).click();
    await settings.getByLabel('Token name').fill('CI deploys');
    // Every site is chosen to start with; "all sites" warns.
    expect(await settings.getByRole('checkbox', { name: /avery-blog/ }).isChecked()).toBe(true);
    await settings.getByRole('checkbox', { name: /All sites/ }).check();
    await settings.getByText('reaches every site you are a member of').waitFor();
    await settings.getByRole('checkbox', { name: /All sites/ }).uncheck();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await settings.getByRole('button', { name: 'Make the token' }).click();
    const secret = settings.locator('.token-secret');
    await secret.waitFor();
    expect(await secret.textContent()).toMatch(/^pbt_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/);
    const token = (await secret.textContent())!;
    await settings.getByRole('button', { name: 'Done' }).click();
    expect(await secret.count()).toBe(0);
    const row = settings.locator('.account-row', { hasText: 'CI deploys' });
    await expect.poll(() => row.textContent()).toContain('deploy on avery-blog');
    // The token works as a bearer, and is nowhere in the browser's storage.
    const whoami = await fetch(`${process.env.PB_API_URL}/api/v1/session`, { headers: { Authorization: `Bearer ${token}` } });
    expect(((await whoami.json()) as { user: { username: string } }).user.username).toBe('avery');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('pbt_');
    await row.getByRole('button', { name: 'Delete CI deploys' }).click();
    await row.getByRole('button', { name: 'Delete for good: CI deploys' }).click();
    await expect.poll(() => row.count()).toBe(0);
    expect((await fetch(`${process.env.PB_API_URL}/api/v1/session`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    await page.keyboard.press('Escape');
  });

  it('approves a pb login from the address it prints, and denies another', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const start = async () => (await (await fetch(`${process.env.PB_API_URL}/api/v1/cli/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'pb on build-box' }),
    })).json()) as { deviceCode: string; userCode: string; verificationUrl: string };
    const poll = (deviceCode: string) => fetch(`${process.env.PB_API_URL}/api/v1/cli/login/poll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceCode }),
    });
    const login = await start();
    expect(login.verificationUrl).toContain(`?cli-login=${login.userCode}`);
    // A browser that is signed out signs in first; the approval follows. (A device of its own: reloading the
    // laptop's page would lose the coverage it has gathered.)
    const desk = await newDevice(`?cli-login=${login.userCode}`);
    const { credentials } = await laptop.cdp.send('WebAuthn.getCredentials', { authenticatorId: laptop.authenticator });
    for (const credential of credentials) await desk.cdp.send('WebAuthn.addCredential', { authenticatorId: desk.authenticator, credential });
    const page = desk.page;
    await dialog(page).getByRole('button', { name: 'Sign in with a passkey' }).click();
    const approval = dialog(page);
    await approval.getByText('pb on build-box').waitFor();
    await approval.getByText(login.userCode, { exact: true }).waitFor();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    // Nothing chosen is refused here, before the server.
    await approval.getByRole('checkbox', { name: 'Deploy previews' }).uncheck();
    await approval.getByRole('button', { name: 'Approve' }).click();
    await approval.getByText('Choose at least one thing').waitFor();
    await approval.getByRole('checkbox', { name: 'Deploy previews' }).check();
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => dialog(page).count()).toBe(0);
    expect(new URL(page.url()).searchParams.has('cli-login')).toBe(false);
    const answer = await poll(login.deviceCode);
    expect(answer.status).toBe(200);
    const approved = (await answer.json()) as { token: string; apiToken: { sites: string[]; scopes: string[] } };
    expect(approved.apiToken).toMatchObject({ sites: ['avery-blog'], scopes: ['deploy'] });

    const phished = await start();
    await page.goto(`${url}?cli-login=${phished.userCode}`);
    await dialog(page).getByRole('button', { name: 'Deny' }).click();
    await expect.poll(() => dialog(page).count()).toBe(0);
    expect((await poll(phished.deviceCode)).status).toBe(403);
    // A code that is used up says so.
    await page.goto(`${url}?cli-login=${phished.userCode}`);
    await dialog(page).getByText('has expired, was already answered').waitFor();
    await dialog(page).getByRole('button', { name: 'Close' }).last().click();
    await expect.poll(() => dialog(page).count()).toBe(0);

    // `pb login --scope` asks for scopes: the known ones are pre-checked, and nothing else.
    const scoped = await start();
    await page.goto(`${url}?cli-login=${scoped.userCode}&scope=projects:read&scope=projects:write&scope=admin`);
    await dialog(page).getByText(scoped.userCode, { exact: true }).waitFor();
    const checked = (name: string) => dialog(page).getByRole('checkbox', { name }).isChecked();
    expect([await checked('Deploy previews'), await checked('Read projects'), await checked('Change projects’ content (pb push)')])
      .toEqual([false, true, true]);
    await dialog(page).getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => dialog(page).count()).toBe(0);
    expect(new URL(page.url()).searchParams.has('scope')).toBe(false);
    const pushing = await poll(scoped.deviceCode);
    expect(((await pushing.json()) as { apiToken: { scopes: string[] } }).apiToken.scopes).toEqual(['projects:read', 'projects:write']);
    await closeDevice(desk);
  });

  it('lists the account’s sites, makes one, and adds, checks and removes a site’s domains', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: 'Account: Avery' }).click();
    await page.getByRole('button', { name: 'Account…' }).click();
    const sites = dialog(page).getByRole('region', { name: 'Sites' });
    await sites.getByText('avery-blog').waitFor();
    await sites.getByLabel('New site name').fill('avery-notes');
    await sites.getByRole('button', { name: 'Create site' }).click();
    await sites.getByRole('button', { name: 'Domains… of avery-notes' }).waitFor();
    // Said inside the modal dialog: the notices behind it are inert.
    await expect.poll(() => sites.getByRole('status').textContent()).toBe('Site avery-notes created.');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');

    // The domains replace the account dialog rather than stacking on it.
    await sites.getByRole('button', { name: 'Domains… of avery-blog' }).click();
    const domains = dialog(page);
    await domains.getByRole('heading', { name: 'Domains of avery-blog' }).waitFor();
    await domains.getByText('No domains yet.').waitFor();
    expect(await dialog(page).count()).toBe(1);
    expect(await axeViolations(page, 'dialog[open]')).toBe('');

    // A pasted address is read as its host, and www is offered too.
    await domains.getByLabel('Domain', { exact: true }).fill('https://example.org/');
    await domains.getByRole('checkbox', { name: 'Also add www.example.org' }).check();
    await domains.getByRole('button', { name: 'Add domain' }).click();
    const row = (name: string) => domains.locator(`li[data-domain="${name}"]`);
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    await row('www.example.org').waitFor();
    await expect.poll(() => domains.getByRole('status').textContent()).toContain('Added example.org and www.example.org.');
    // Focus moves to what comes next: copying the first one's record.
    expect(await focused()).toBe('Copy value of the TXT record for example.org');
    expect(await row('www.example.org').locator('dd code').first().textContent()).toBe('_pb-verify.www.example.org');
    const value = (await row('www.example.org').locator('dd code').nth(1).textContent())!;
    expect(value).toMatch(/^pb-verify=[a-z2-7]{26}$/);
    expect(await row('www.example.org').textContent()).toContain('Point www.example.org at sites.example.net with a CNAME record.');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    // Copying works with or without clipboard access: without it, the value is selected to copy by hand. The status
    // is emptied as each action starts, so the same message twice is read out twice.
    await domains.getByRole('status').evaluate((status) => {
      const seen: string[] = [];
      new MutationObserver(() => seen.push(status.textContent ?? '')).observe(status, { childList: true, characterData: true, subtree: true });
      Object.assign(window, { statusSeen: seen });
    });
    const copyValue = row('www.example.org').getByRole('button', { name: 'Copy value of the TXT record for www.example.org' });
    await copyValue.click();
    await expect.poll(() => domains.getByRole('status').textContent()).toMatch(/^(Copied|Selected) the value of the TXT record for www\.example\.org/);
    await copyValue.click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { statusSeen: string[] }).statusSeen.filter(Boolean).length)).toBe(2);

    await row('example.org').getByRole('button', { name: 'Check now: example.org' }).click();
    await expect.poll(() => domains.getByRole('status').textContent()).toBe('example.org: Waiting for the TXT record: none was found yet.');
    dns!.setTxt('_pb-verify.www.example.org', value);
    await row('www.example.org').getByRole('button', { name: 'Check now: www.example.org' }).click();
    await expect.poll(() => row('www.example.org').textContent()).toContain('Verified: the site is served at https://www.example.org.');
    expect(await row('www.example.org').textContent()).toContain('primary');
    expect(await row('www.example.org').locator('dl').count()).toBe(0);
    expect(await axeViolations(page, 'dialog[open]')).toBe('');

    // An editor of the site sees its domains without changing them; and a domain whose record went away has lapsed.
    // pb-api lapses one only after days, and makes editors through another account, so its answers are edited here.
    await page.route(/\/api\/v1\/sites$/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items: { name: string; role: string }[] };
      await route.fulfill({ response, json: { items: body.items.map((site) => ({ ...site, role: 'editor' })) } });
    });
    await page.route(/\/sites\/avery-blog\/domains$/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items: Record<string, unknown>[] };
      const lapsed = { status: 'lapsed', verifiedAt: null, failingSince: '2026-12-01T10:00:00Z', lapsedAt: '2026-12-04T10:00:00Z', primary: false };
      await route.fulfill({ response, json: { items: body.items.map((view) => (view.domain === 'www.example.org' ? { ...view, ...lapsed } : view)) } });
    });
    // Closing the domains goes back to the account dialog, on the button that opened them.
    await page.keyboard.press('Escape');
    const account = dialog(page);
    await account.getByRole('heading', { name: 'Your account' }).waitFor();
    await expect.poll(focused).toBe('Domains… of avery-blog');
    await account.getByRole('button', { name: 'Domains… of avery-blog' }).click();
    await domains.getByText('Only the site\'s owners can change its domains.').waitFor();
    await expect.poll(() => row('www.example.org').textContent()).toContain('Lapsed: the TXT record has not been found since');
    expect(await domains.getByRole('button', { name: /^Check now|^Delete/ }).count()).toBe(0);
    expect(await domains.getByLabel('Domain', { exact: true }).count()).toBe(0);
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await page.unrouteAll();
    await page.keyboard.press('Escape');

    // Nothing can be added before the list is read.
    const readList = await hold(page, /\/sites\/avery-blog\/domains$/);
    await account.getByRole('button', { name: 'Domains… of avery-blog' }).click();
    await domains.getByText('Reading the domains…').waitFor();
    expect(await domains.getByLabel('Domain', { exact: true }).count()).toBe(0);
    readList();
    await row('www.example.org').waitFor();
    await page.unrouteAll();

    // Removing one moves focus to its neighbour, and a check of it that answers afterwards is ignored.
    const answerCheck = await hold(page, /\/domains\/www\.example\.org\/verify$/);
    await row('www.example.org').getByRole('button', { name: 'Check now: www.example.org' }).click();
    await row('www.example.org').getByRole('button', { name: 'Delete www.example.org' }).click();
    await row('www.example.org').getByRole('button', { name: 'Delete for good: www.example.org' }).click();
    await expect.poll(() => row('www.example.org').count()).toBe(0);
    expect(await focused()).toBe('Check now: example.org');
    await expect.poll(() => domains.getByRole('status').textContent()).toContain('Removed www.example.org.');
    const checked = page.waitForResponse(/\/verify$/);
    answerCheck();
    await (await checked).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await domains.getByRole('alert').count()).toBe(0);
    expect(await domains.getByRole('status').textContent()).toContain('Removed www.example.org.');
    await page.unrouteAll();

    // Removing the last moves focus to the form.
    await row('example.org').getByRole('button', { name: 'Delete example.org' }).click();
    await row('example.org').getByRole('button', { name: 'Delete for good: example.org' }).click();
    await domains.getByText('No domains yet.').waitFor();
    expect(await page.evaluate(() => document.activeElement?.getAttribute('name'))).toBe('domain');
    await page.keyboard.press('Escape');
    await account.getByRole('heading', { name: 'Your account' }).waitFor();
    await page.keyboard.press('Escape');
    await expect.poll(() => dialog(page).count()).toBe(0);
    await expect.poll(focused).toBe('Account: Avery');
  });

  it('adds, promotes and removes a site’s members, keeps its only owner, and lets members leave', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const bob = await newDevice();
    await signUp(bob.page, 'bob', 'Bob');
    const { page } = laptop;
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.getAttribute('name'));
    const sites = await accountSites(page);
    await sites.getByRole('button', { name: 'Members… of avery-blog' }).click();
    const members = dialog(page);
    await members.getByRole('heading', { name: 'Members of avery-blog' }).waitFor();
    const role = (name: string) => members.getByRole('combobox', { name: `Role of ${name}` });
    const said = () => members.getByRole('status').textContent();
    const add = async (username: string, as: 'Owner' | 'Editor' = 'Editor') => {
      await members.getByLabel('Username').fill(username);
      await members.getByLabel('Role', { exact: true }).selectOption({ label: as });
      await members.getByRole('button', { name: 'Add member' }).click();
    };

    // The only owner can be neither demoted nor removed, and the note beside those controls says why.
    await role('avery').waitFor();
    expect(await members.locator('[data-member="avery"]').textContent()).toContain('avery (you)');
    expect(await role('avery').isDisabled()).toBe(true);
    expect(await role('avery').getAttribute('aria-describedby')).toBe('members-sole-owner');
    expect(await members.getByRole('button', { name: 'Remove avery' }).isDisabled()).toBe(true);
    await members.getByText('A site needs an owner; make someone else owner first.').waitFor();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');

    // A name with no account is refused beside the field; a typed name is read as pb-api keeps it.
    await add('zed');
    await members.getByRole('alert').getByText('There is no account named zed.').waitFor();
    expect(await members.getByLabel('Username').getAttribute('aria-invalid')).toBe('true');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await add(' Bob ');
    await expect.poll(said).toBe('bob is now an editor of avery-blog.');
    expect(await members.getByRole('alert').count()).toBe(0);

    // A second owner frees the first one's controls; the select keeps the focus through the change.
    await role('bob').selectOption('owner');
    await expect.poll(said).toBe('bob is now an owner of avery-blog.');
    await expect.poll(() => role('avery').isDisabled()).toBe(false);
    expect(await focused()).toBe('Role of bob');
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await role('bob').selectOption('editor');
    await expect.poll(said).toBe('bob is now an editor of avery-blog.');

    // Removing takes a second press, then focus goes to the form.
    await members.getByRole('button', { name: 'Remove bob' }).click();
    await members.getByRole('button', { name: 'Yes, remove: bob' }).click();
    await expect.poll(said).toBe('Removed bob from avery-blog.');
    expect(await members.locator('[data-member="bob"]').count()).toBe(0);
    expect(await focused()).toBe('username');
    await add('bob');
    await expect.poll(said).toBe('bob is now an editor of avery-blog.');
    await page.keyboard.press('Escape');
    await dialog(page).getByRole('heading', { name: 'Your account' }).waitFor();
    await expect.poll(focused).toBe('Members… of avery-blog');

    // Demoting herself asks first; then she sees the site as an editor does, and leaves it, after a second press.
    await sites.getByRole('button', { name: 'Members… of avery-notes' }).click();
    await add('bob', 'Owner');
    await expect.poll(said).toBe('bob is now an owner of avery-notes.');
    await role('avery').selectOption('editor');
    await members.getByText('You will no longer manage this site.').waitFor();
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await members.getByRole('button', { name: 'Keep me an owner' }).click();
    expect(await role('avery').inputValue()).toBe('owner');
    expect(await focused()).toBe('Role of avery');
    await role('avery').selectOption('editor');
    await members.getByRole('button', { name: 'Make me an editor' }).click();
    await expect.poll(said).toBe('You are now an editor of avery-notes.');
    expect(await members.getByRole('combobox').count()).toBe(0);
    expect(await members.getByLabel('Username').count()).toBe(0);
    expect(await axeViolations(page, 'dialog[open]')).toBe('');
    await members.getByRole('button', { name: 'Leave site avery-notes' }).click();
    await members.getByText('You will no longer see the projects others keep in this site.').waitFor();
    await members.getByRole('button', { name: 'Yes, leave: avery-notes' }).click();
    await dialog(page).getByRole('heading', { name: 'Your account' }).waitFor();
    await sites.getByText('avery-blog').waitFor();
    expect(await sites.getByRole('listitem').filter({ hasText: 'avery-notes' }).count()).toBe(0);
    // The button that opened the members went with the site, so the focus goes to the new site's name. That she
    // left is said once, in the Sites section: the notices behind the modal dialog are inert.
    await expect.poll(focused).toBe('site-name');
    await expect.poll(() => sites.getByRole('status').textContent()).toBe('You are no longer in avery-notes.');
    expect(await page.locator('.notices').textContent()).not.toContain('no longer in');
    await page.keyboard.press('Escape');

    // Bob, in his own browser, sees avery-blog as its editor, and leaves it.
    const bobSites = await accountSites(bob.page);
    await bobSites.getByText('editor: previews only').waitFor();
    await bobSites.getByRole('button', { name: 'Members… of avery-blog' }).click();
    const bobMembers = dialog(bob.page);
    await bobMembers.locator('[data-member="bob"]').getByText('(you)', { exact: false }).waitFor();
    expect(await bobMembers.getByRole('combobox').count()).toBe(0);
    expect(await axeViolations(bob.page, 'dialog[open]')).toBe('');
    await bobMembers.getByRole('button', { name: 'Leave site avery-blog' }).click();
    await bobMembers.getByText('You will no longer see the projects others keep in this site.').waitFor();
    await bobMembers.getByRole('button', { name: 'Yes, leave: avery-blog' }).click();
    await dialog(bob.page).getByRole('heading', { name: 'Your account' }).waitFor();
    await bobSites.getByText('avery-notes').waitFor();
    expect(await bobSites.getByRole('listitem').filter({ hasText: 'avery-blog' }).count()).toBe(0);
    await expect.poll(() => bobSites.getByRole('status').textContent()).toBe('You are no longer in avery-blog.');
    await closeDevice(bob);
  });

  it('deletes the open project from the account, and restores it from Recently deleted, which settles its conflict', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: /^Projects:/ }).click();
    const projects = page.locator('.projects-modal');
    const open = projects.locator('.project-row.current');
    const name = (await open.locator('strong').first().textContent())!;
    const focusedIn = (selector: string) => page.evaluate((within) => document.activeElement?.closest(within) !== null, selector);
    // Recently deleted, open already, takes in what is deleted while it is open.
    await projects.locator('summary', { hasText: 'Recently deleted' }).click();
    await projects.locator('.account-trash').waitFor();
    await expect.poll(() => projects.locator('.account-trash').textContent()).not.toContain('Loading');
    await open.getByRole('button', { name: `Delete from account ${name}` }).click();
    expect(await axeViolations(page, '.projects-modal')).toBe('');
    await open.getByRole('button', { name: `Yes, delete from account: ${name}` }).click();
    // The open copy says at once that it is no longer synced; the button went, so focus goes where the project went.
    await page.locator('.save-conflict').getByText('This project was deleted from your account').waitFor();
    await expect.poll(() => focusedIn('.recently-deleted summary')).toBe(true);

    const row = projects.locator('.account-trash li', { hasText: name });
    await expect.poll(() => row.textContent()).toContain('It still counts toward your storage until it is removed for good on');
    expect(await axeViolations(page, '.projects-modal')).toBe('');
    await row.getByRole('button', { name: `Restore ${name} to your account` }).click();
    await expect.poll(() => row.count()).toBe(0);
    // Its row went too, so focus goes to the restored project's.
    await expect.poll(() => focusedIn('.project-row.current')).toBe(true);
    await expect.poll(() => page.locator('.save-conflict').count()).toBe(0);
    await expect.poll(() => status(page)).toBe('All changes saved · Synced');
    await projects.getByRole('button', { name: 'Close' }).click();
  });

  it('signs out, and the editor keeps working on this device', async (context) => {
    if (!laptop) return context.skip(unavailable ?? 'no account');
    const { page } = laptop;
    await page.getByRole('button', { name: 'Account: Avery' }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in' }).waitFor();
    const before = await headings(page);
    await addHeading(page);
    await expect.poll(() => headings(page)).toBe(before + 1);
    await expect.poll(() => status(page)).toBe('All changes saved');
    await closeDevice(laptop);
  });
});
