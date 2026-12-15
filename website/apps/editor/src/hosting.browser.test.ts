/**
 * The whole publishing stack with accounts: pb-api (built from website/services/platform, with a signing key), pb-host
 * (in this process, with pb-api's public keys), pb-assets (built from website/services/asset-pipeline, with the same
 * keys and pb-api's domain map) and the editor on the Vite dev server. It creates a site in the publish dialog, uploads
 * an image with an upload token, deploys a preview with a deploy token, checks the preview's HTML, makes it live, serves
 * it at a custom domain verified against a DNS stub (test/dns-stub.ts) until the domain is removed, shows another
 * user's deploy token refused for this site, and signs the CLI in with `pb login --with-token` to `pb deploy` to the
 * same stack. Then the content CLI: `pb pull` a project's posts into Markdown files, `pb push` edits back, a push
 * refused because a site editor pushed meanwhile, and the merge that follows. No token is set by hand anywhere:
 * every one comes from pb-api.
 *
 * It needs Go, like account.browser.test.ts: without it, it skips unless PB_REQUIRE_GO=1; and Chromium, or
 * SKIP_BROWSER=1 to skip.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { createEmptyDocument, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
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

/** Calls pb-api from the page, as the signed-in user, with any extra `headers` (If-Match, say). */
function call(page: Page, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: Record<string, unknown> }> {
  return page.evaluate(async ([method, path, body, headers]) => {
    const session = (await (await fetch('/api/v1/session')).json()) as { csrfToken: string };
    const response = await fetch(`/api/v1${path as string}`, {
      method: method as string,
      headers: { 'Content-Type': 'application/json', 'X-PB-CSRF': session.csrfToken, ...(headers as Record<string, string>) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  }, [method, path, body, headers] as const);
}

/** Runs the CLI's build (apps/cli/dist), with `input` on standard input; never rejects. */
function pb(args: string[], env: NodeJS.ProcessEnv, input = ''): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(websiteDir, 'apps/cli/dist/bin.js'), ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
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
    expect(await pb(['login', '--with-token', '--api', apiUrl], env, `${token}\n`)).toMatchObject({ code: 0, out: expect.stringContaining('as alice') });
    const { stdout } = await run(process.execPath, [cli, 'deploy', docFile, '--site', 'alice-blog'], { env });
    const preview = /Preview: (\S+)/.exec(stdout)![1]!;
    expect((await visit(new URL(preview).host)).text).toContain('<title>From the CLI</title>');
    // A preview token cannot make it live.
    await expect(run(process.execPath, [cli, 'promote', /as ([a-z2-7]{12})/.exec(stdout)![1]!, '--site', 'alice-blog'], { env })).rejects.toThrow(/promote|owner|scope|forbidden/i);
    await takeCoverage(alice.page);
    await alice.context.close();
  });
});

describe('the content CLI', () => {
  it('pulls a project into Markdown files, pushes edits, and merges a site editor\'s push before pushing again', async (context) => {
    if (!browser) return context.skip();
    if (unavailable) return context.skip(unavailable);
    // alice and bob have accounts already: an owner and an editor of a new site.
    const owner = await signUp('ada');
    const editor = await signUp('ben');
    const site = await call(owner.page, 'POST', '/sites', { name: 'cli-blog' });
    expect(site.status).toBe(201);
    expect((await call(owner.page, 'PUT', '/sites/cli-blog/members/ben', { role: 'editor' })).status).toBe(200);

    // A project with two posts, one with an uploaded image as its cover and in its body.
    const upload = await call(owner.page, 'POST', '/upload-tokens', {});
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png(40, 20))], { type: 'image/png' }), 'fern.png');
    const uploaded = await fetch(`${upload.data.assetsUrl as string}/v1/assets`, {
      method: 'POST', body: form, headers: { 'X-PB-Upload': '1', Authorization: `Bearer ${upload.data.token as string}` },
    });
    expect(uploaded.status).toBe(201);
    const asset = (await uploaded.json()) as AssetRef;
    const doc: SiteDocument = {
      ...createEmptyDocument(),
      assets: { [asset.id]: asset },
      content: {
        posts: [
          { id: 'post-hello', route: '/blog/hello', title: 'Hello', excerpt: null, tags: ['news'], publishedAt: '2026-01-01T00:00:00Z', body: `Hi.\n\n![A fern](asset:${asset.id})`, coverImage: { assetId: asset.id, alt: 'A fern' } },
          { id: 'post-second', route: '/blog/second', title: 'Second', excerpt: null, tags: [], publishedAt: null, body: 'A draft.' },
        ],
        projects: [],
        postsListing: { route: '/blog', title: 'Blog' },
      },
    };
    const project = await call(owner.page, 'POST', '/projects', { name: 'CLI blog', siteId: (site.data as { id: string }).id, document: doc });
    expect(project.status).toBe(201);
    const id = (project.data.project as { id: string }).id;
    const documentPath = `/projects/${id}/configurations/main/document`;
    const token = async (scopes: string[]) => (await call(owner.page, 'POST', '/account/tokens', { name: scopes.join(' '), sites: ['cli-blog'], scopes })).data.token as string;
    const readWrite = await token(['projects:read', 'projects:write']);
    const readOnly = await token(['projects:read']);

    const env = { ...process.env, XDG_CONFIG_HOME: join(workDir, 'content-cli-config'), PB_API_TOKEN: '' };
    expect((await pb(['login', '--with-token', '--api', apiUrl], env, `${readWrite}\n`)).code).toBe(0);
    const dir = join(workDir, 'cli-blog');
    const file = (path: string) => join(dir, path);
    const edit = async (path: string, from: string, to: string) => writeFile(file(path), (await readFile(file(path), 'utf8')).replace(from, to));
    expect(await pb(['pull', '--project', 'CLI blog', '--dir', dir], env)).toMatchObject({ code: 0, out: expect.stringContaining('2 added') });
    const hello = await readFile(file('posts/hello.md'), 'utf8');
    expect(hello).toContain(`assetId: "${asset.id}"`);
    expect(hello).toContain(`![A fern](asset:${asset.id})`);

    await edit('posts/hello.md', 'title: "Hello"', 'title: "Hello from the CLI"');
    await writeFile(file('posts/new-idea.md'), '---\ntitle: New idea\nroute: /blog/new-idea\n---\n\nSoon.\n');
    const dry = await pb(['push', '--dir', dir, '--dry-run', '--json'], env);
    expect(dry.code).toBe(0);
    expect((JSON.parse(dry.out) as { changes: { status: string; path: string }[] }).changes.map((change) => `${change.status} ${change.path}`))
      .toEqual(['M posts/hello.md', 'A posts/new-idea.md']);
    const pushed = await pb(['push', '--dir', dir], env);
    expect(pushed.code).toBe(0);
    const revision = /as (rev_[a-z2-7]+)/.exec(pushed.out)![1]!;
    const pulled = (await call(owner.page, 'GET', documentPath)).data as unknown as SiteDocument;
    expect(pulled.content!.posts.map((post) => post.title)).toEqual(['Hello from the CLI', 'Second', 'New idea']);
    const revisions = (await call(owner.page, 'GET', `/projects/${id}/revisions?configuration=main`)).data.items as { id: string; kind: string }[];
    expect(revisions.find((rev) => rev.id === revision)?.kind).toBe('import');

    // The editor pushes from the head meanwhile; the CLI's push onto the old one is refused and names him.
    const head = ((await call(editor.page, 'GET', `/projects/${id}/configurations`)).data.items as { revisionId: string }[])[0]!.revisionId;
    expect(head).toBe(revision);
    const theirs = { ...pulled, content: { ...pulled.content!, posts: pulled.content!.posts.map((post) => (post.id === 'post-hello' ? { ...post, excerpt: 'From ben' } : post)) } };
    expect((await call(editor.page, 'POST', `/projects/${id}/configurations/main/revisions`, { document: theirs, kind: 'checkpoint' }, { 'If-Match': `"${head}"` })).status).toBe(201);
    await edit('posts/second.md', 'A draft.', 'A longer draft.');
    const moved = await pb(['push', '--dir', dir], env);
    expect(moved.code).toBe(1);
    expect(moved.err).toMatch(/main moved since your last pull: ben pushed rev_\S+ at /);

    expect((await pb(['pull', '--dir', dir], env)).code).toBe(0);
    expect((await pb(['push', '--dir', dir], env)).code).toBe(0);
    const merged = ((await call(owner.page, 'GET', documentPath)).data as unknown as SiteDocument).content!.posts;
    expect(merged.map((post) => [post.excerpt, post.body])).toEqual([['From ben', `Hi.\n\n![A fern](asset:${asset.id})`], [null, 'A longer draft.'], [null, 'Soon.']]);

    // An image that is not in the document is refused before anything is sent.
    await edit('posts/new-idea.md', 'Soon.', '![Lost](asset:nowhere)');
    const missing = await pb(['push', '--dir', dir], env);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('missing-asset');
    // A token that may only read cannot push.
    await edit('posts/new-idea.md', '![Lost](asset:nowhere)', 'Later.');
    const readOnlyPush = await pb(['push', '--dir', dir], { ...env, PB_API_TOKEN: readOnly, PB_API_URL: apiUrl });
    expect(readOnlyPush.code).toBe(1);
    expect(readOnlyPush.err).toContain('Run pb login again and choose it');

    for (const device of [owner, editor]) {
      await takeCoverage(device.page);
      await device.context.close();
    }
  });
});
