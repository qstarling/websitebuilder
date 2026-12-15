/**
 * The whole publishing stack with accounts: pb-api (built from website/services/platform, with a signing key), pb-host
 * (in this process, with pb-api's public keys), pb-assets (built from website/services/asset-pipeline, with the same
 * keys and pb-api's domain map) and the editor on the Vite dev server. It creates a site in the publish dialog, uploads
 * an image with an upload token, deploys a preview with a deploy token, checks the preview's HTML, makes it live, serves
 * it at a custom domain verified against a DNS stub (test/dns-stub.ts) until the domain is removed, shows another
 * user's deploy token refused for this site, and signs the CLI in with `pb login --with-token` to `pb deploy` to the
 * same stack. No token is set by hand anywhere: every one comes from pb-api.
 *
 * It needs Go, like account.browser.test.ts: without it, it skips unless PB_REQUIRE_GO=1; and Chromium, or
 * SKIP_BROWSER=1 to skip.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { HostStore, createHost, fixedKeys, parseDeployKeys, watchDomains } from '@portfolio-blog/host';
import { markSkipped, startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';
import { startDnsStub, type DnsStub } from '../test/dns-stub';

const websiteDir = fileURLToPath(new URL('../../..', import.meta.url));
const run = promisify(execFile);
let browser: Browser | undefined;
let editor: ViteDevServer | undefined;
const children: ChildProcess[] = [];
let host: Server | undefined;
/** pb-host's domain map, read from pb-api. */
let domains: Awaited<ReturnType<typeof watchDomains>> | undefined;
/** The DNS server pb-api asks for domains' TXT records. */
let dns: DnsStub | undefined;
let workDir = '';
let editorUrl = '';
let apiUrl = '';
let hostPort = 0;
let unavailable: string | null = null;
const logs: string[] = [];

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function start(binary: string, args: string[], env: Record<string, string>): ChildProcess {
  const child = spawn(binary, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  children.push(child);
  return child;
}

async function waitFor(url: string, child: ChildProcess) {
  for (let tries = 0; tries < 300; tries++) {
    if (child.exitCode !== null) throw new Error(`a service exited:\n${logs.join('')}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${url} did not answer:\n${logs.join('')}`);
}

/** A small opaque PNG, so pb-assets has real pixels to encode quickly. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (data: Buffer) => {
    let c = 0xffffffff;
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set([x * 4, y * 4, 128], y * (width * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    if (process.env.SKIP_BROWSER === '1') return;
    throw new Error(`Chromium could not be launched; install it with \`pnpm exec playwright install chromium\`, or set SKIP_BROWSER=1. ${String(error)}`);
  }
  try {
    await run('go', ['version']);
  } catch {
    if (process.env.PB_REQUIRE_GO === '1') throw new Error('Go is not installed, and PB_REQUIRE_GO=1 needs it to build pb-api and pb-assets.');
    unavailable = 'Go is not installed, so pb-api and pb-assets cannot be built: the hosting browser tests are skipped.';
    console.warn(`\n[hosting.browser.test] SKIPPED: ${unavailable}\n`);
    await markSkipped('hosting.browser', 'Go is not installed, so pb-api and pb-assets cannot be built');
    return;
  }
  workDir = await mkdtemp(join(tmpdir(), 'pb-hosting-test-'));
  const apiBinary = join(workDir, 'pb-api');
  const assetsBinary = join(workDir, 'pb-assets');
  await Promise.all([
    run('go', ['build', '-o', apiBinary, './cmd/pb-api'], { cwd: join(websiteDir, 'services/platform') }),
    run('go', ['build', '-o', assetsBinary, './cmd/pb-assets'], { cwd: join(websiteDir, 'services/asset-pipeline') }),
  ]);
  const keyFile = join(workDir, 'signing.pem');
  const { stdout: publicKeys } = await run(apiBinary, ['keys', 'generate', '-out', keyFile]);
  const keysFile = join(workDir, 'deploy-keys.json');
  await writeFile(keysFile, publicKeys);

  const [apiPort, assetsPort] = [await freePort(), await freePort()];
  hostPort = await freePort();
  apiUrl = `http://127.0.0.1:${apiPort}`;
  process.env.PB_API_URL = apiUrl;
  editor = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-hosting-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: 'localhost' },
  });
  await editor.listen();
  editorUrl = editor.resolvedUrls!.local[0]!.replace('127.0.0.1', 'localhost');
  const origin = new URL(editorUrl).origin;

  dns = await startDnsStub();
  const hostToken = randomBytes(32).toString('hex');
  const assets = start(assetsBinary, ['serve', '-addr', `127.0.0.1:${assetsPort}`, '-store', join(workDir, 'assets'),
    '-allow-origin', origin, '-deploy-keys', keysFile, '-widths', '32,64', '-formats', 'webp'], {});
  const api = start(apiBinary, ['serve', '-dev', '-migrate', '-addr', `127.0.0.1:${apiPort}`, '-public-url', `http://localhost:${apiPort}`,
    '-rp-id', 'localhost', '-allow-origin', origin, '-signup', 'open', '-log-level', 'warn',
    '-host-url', `http://127.0.0.1:${hostPort}`, '-assets-url', `http://127.0.0.1:${assetsPort}`,
    // Sites under localhost, as the editor is: same-site, which only a test allows.
    '-sites-url', `http://localhost:${hostPort}`, '-allow-same-site-sites', '-dns-resolver', dns.address], {
    PB_API_SECRET: randomBytes(32).toString('hex'), PB_API_DATABASE_URL: `sqlite:${join(workDir, 'pb-api.db')}`, PB_API_SIGNING_KEY_FILE: keyFile,
    PB_API_HOST_TOKEN: hostToken,
  });
  await Promise.all([waitFor(`${apiUrl}/healthz`, api), waitFor(`http://127.0.0.1:${assetsPort}/healthz`, assets)]);

  // pb-host, with the keys pb-api printed (deploys need pb-api's deploy tokens) and pb-api's domain map, polled often
  // so a verified or removed domain shows within the test's polls.
  domains = await watchDomains(`${apiUrl}/api/v1/host/domains`, { token: hostToken, cachePath: join(workDir, 'domains-cache.json'), intervalMs: 200 });
  const store = await HostStore.open(join(workDir, 'host'));
  host = createHttpServer(createHost({
    store, sitesUrl: `http://localhost:${hostPort}`, allowedOrigins: [origin], deployKeys: fixedKeys(parseDeployKeys(publicKeys)), domains,
  }).handle);
  await new Promise<void>((resolve) => host!.listen(hostPort, '127.0.0.1', resolve));
}, 300_000);

afterAll(async () => {
  await writeCoverage('hosting.browser');
  await browser?.close();
  await editor?.close();
  for (const child of children) child.kill();
  domains?.close();
  await dns?.close();
  if (host) {
    host.closeAllConnections();
    await new Promise((resolve) => host!.close(resolve));
  }
  delete process.env.PB_API_URL;
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

interface Device {
  context: BrowserContext;
  page: Page;
}

/** A new browser that signs up as `username`. */
async function signUp(username: string): Promise<Device> {
  const context = await browser!.newContext();
  const page = await context.newPage();
  await startCoverage(page);
  const cdp: CDPSession = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  await page.goto(editorUrl);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.getByRole('button', { name: 'Create an account' }).click();
  await dialog.getByLabel('Username').fill(username);
  await dialog.getByLabel('Display name').fill(username);
  await dialog.getByRole('button', { name: 'Create account with a passkey' }).click();
  await dialog.getByRole('button', { name: 'I have saved them' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Not now' }).click();
  await expect.poll(() => page.locator('dialog[open]').count()).toBe(0);
  return { context, page };
}

/** Calls pb-api from the page, as the signed-in user. */
function call(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  return page.evaluate(async ([method, path, body]) => {
    const session = (await (await fetch('/api/v1/session')).json()) as { csrfToken: string };
    const response = await fetch(`/api/v1${path as string}`, {
      method: method as string,
      headers: { 'Content-Type': 'application/json', 'X-PB-CSRF': session.csrfToken },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  }, [method, path, body] as const);
}

/** GETs `path` from pb-host as the site or preview at `hostName` would be reached. */
function visit(hostName: string, path = '/'): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: hostPort, path, headers: { host: hostName } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

let alice: Device | undefined;

describe('publishing with an account', () => {
  it('uploads an image with an upload token, deploys a preview with a deploy token, and makes it live', async (context) => {
    if (!browser) return context.skip();
    if (unavailable) return context.skip(unavailable);
    alice = await signUp('alice');
    const { page } = alice;

    // The image goes to the account's asset server, with an upload token: no address or token to fill in.
    await page.getByRole('button', { name: '+ image' }).click();
    await page.getByText("Uploads go to your account's asset server.").waitFor();
    await page.locator('input[name="image-file"]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png(80, 40) });
    await expect.poll(() => page.getByTestId('image-asset').textContent(), { timeout: 60_000 }).toContain('photo.png · 80×40');

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const modal = page.locator('.modal');
    await modal.getByText('Host').click();
    // Her account has no site yet: she creates one here.
    await modal.getByLabel('New site name').fill('alice-blog');
    await modal.getByRole('button', { name: 'Create site' }).click();
    const site = modal.locator('select[name="site-name"]');
    await expect.poll(() => site.inputValue()).toBe('alice-blog');
    expect(await modal.locator('[name="host-token"]').count()).toBe(0);
    await modal.getByRole('button', { name: 'Deploy preview' }).click();
    const result = page.getByTestId('deploy-result');
    await result.waitFor({ timeout: 60_000 });
    const previewUrl = (await result.locator('a').first().getAttribute('href'))!;
    expect(previewUrl).toMatch(new RegExp(`^http://[a-z2-7]{12}--alice-blog\\.localhost:${hostPort}$`));
    const preview = await visit(new URL(previewUrl).host);
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('<html');
    // The image was bundled into the deploy, from pb-assets.
    const image = /src="(\/assets\/photo-[^"]+)"/.exec(preview.text)?.[1];
    expect(image).toBeDefined();
    expect((await visit(new URL(previewUrl).host, image)).status).toBe(200);

    await result.getByRole('button', { name: 'Make it live' }).click();
    await expect.poll(() => result.textContent()).toContain('Live at');
    expect((await visit(`alice-blog.localhost:${hostPort}`)).text).toBe(preview.text);
    // Nothing secret was kept in the browser.
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(stored).not.toContain('pbdt1.');
    expect(stored).not.toContain('pbt_');
  });

  it('serves the live site at a custom domain once its TXT record is found, and stops when the domain is removed', async (context) => {
    if (!alice) return context.skip(unavailable ?? 'no account');
    const { page } = alice;
    const live = (await visit(`alice-blog.localhost:${hostPort}`)).text;
    const ask = async (name: string) => (await fetch(`http://127.0.0.1:${hostPort}/tls/ask?domain=${name}`)).status;
    expect(await ask('www.example.org')).toBe(404);
    // The publish dialog is still open from the deploy; its domains replace it rather than stacking on it.
    const publish = page.getByRole('dialog', { name: 'Publish report' });
    await publish.getByRole('button', { name: 'Domains… of alice-blog' }).click();
    const dialog = page.locator('dialog[open]');
    await dialog.getByRole('heading', { name: 'Domains of alice-blog' }).waitFor();
    expect(await publish.count()).toBe(0);
    await dialog.getByLabel('Domain', { exact: true }).fill('www.example.org');
    await dialog.getByRole('button', { name: 'Add domain' }).click();
    const row = dialog.locator('li[data-domain="www.example.org"]');
    const value = (await row.locator('dd code').nth(1).textContent())!;
    dns!.setTxt('_pb-verify.www.example.org', value);
    await row.getByRole('button', { name: 'Check now: www.example.org' }).click();
    await expect.poll(() => row.textContent()).toContain('Verified: the site is served at https://www.example.org.');
    // pb-host reads the verified domain from pb-api's map, and allows it a certificate.
    await expect.poll(async () => (await visit('www.example.org')).status).toBe(200);
    expect((await visit('www.example.org')).text).toBe(live);
    expect(await ask('www.example.org')).toBe(200);

    await row.getByRole('button', { name: 'Delete www.example.org' }).click();
    await row.getByRole('button', { name: 'Delete for good: www.example.org' }).click();
    await expect.poll(async () => (await visit('www.example.org')).status).toBe(421);
    expect(await ask('www.example.org')).toBe(404);
    // Closing them goes back to the top bar's Publish button, which opened the report they replaced.
    await page.keyboard.press('Escape');
    await expect.poll(() => dialog.count()).toBe(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Publish');
  });

  it('refuses another user\'s deploy token for this site', async (context) => {
    if (!alice) return context.skip(unavailable ?? 'no account');
    const bob = await signUp('bob');
    expect(await call(bob.page, 'POST', '/sites', { name: 'bob-blog' })).toMatchObject({ status: 201 });
    const own = await call(bob.page, 'POST', '/sites/bob-blog/deploy-tokens', {});
    expect(own.status).toBe(201);
    const token = own.data.token as string;
    // pb-api will not issue one for alice's site…
    expect((await call(bob.page, 'POST', '/sites/alice-blog/deploy-tokens', {})).status).toBe(404);
    // …and pb-host refuses bob's token there.
    const refused = await fetch(`http://127.0.0.1:${hostPort}/v1/sites/alice-blog/deploys`, { headers: { Authorization: `Bearer ${token}` } });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('wrong-site');
    expect((await fetch(`http://127.0.0.1:${hostPort}/v1/sites/bob-blog/deploys`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
    // A production deploy needs the owner's production token.
    const preview = await fetch(`http://127.0.0.1:${hostPort}/v1/sites/bob-blog/production`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-PB-Deploy': '1', 'Content-Type': 'application/json' }, body: '{"deploy":"abcdefghijkl"}',
    });
    expect(preview.status).toBe(403);
    await takeCoverage(bob.page);
    await bob.context.close();
  });

  it('signs the CLI in with pb login --with-token, and pb deploy goes to the same host', async (context) => {
    if (!alice) return context.skip(unavailable ?? 'no account');
    const made = await call(alice.page, 'POST', '/account/tokens', { name: 'laptop', sites: ['alice-blog'], scopes: ['deploy'] });
    expect(made.status).toBe(201);
    const token = made.data.token as string;
    const config = join(workDir, 'cli-config');
    const doc = createEmptyDocument();
    const [first] = Object.values(doc.pages);
    doc.pages = { home: { ...first!, id: 'home', route: '/', title: 'From the CLI' } };
    const docFile = join(workDir, 'cli-site.json');
    await writeFile(docFile, JSON.stringify(doc));
    const cli = join(websiteDir, 'apps/cli/dist/bin.js');
    const env = { ...process.env, XDG_CONFIG_HOME: config, PB_HOST_TOKEN: '', PB_API_TOKEN: '' };
    const login = spawn(process.execPath, [cli, 'login', '--with-token', '--api', apiUrl], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let loginOut = '';
    login.stdout.on('data', (chunk: Buffer) => { loginOut += chunk.toString(); });
    login.stderr.on('data', (chunk: Buffer) => { loginOut += chunk.toString(); });
    login.stdin.end(`${token}\n`);
    expect(await new Promise((resolve) => login.on('close', resolve))).toBe(0);
    expect(loginOut).toContain('as alice');
    const { stdout } = await run(process.execPath, [cli, 'deploy', docFile, '--site', 'alice-blog'], { env });
    const preview = /Preview: (\S+)/.exec(stdout)![1]!;
    expect((await visit(new URL(preview).host)).text).toContain('<title>From the CLI</title>');
    // A preview token cannot make it live.
    await expect(run(process.execPath, [cli, 'promote', /as ([a-z2-7]{12})/.exec(stdout)![1]!, '--site', 'alice-blog'], { env })).rejects.toThrow(/promote|owner|scope|forbidden/i);
    await takeCoverage(alice.page);
    await alice.context.close();
  });
});
