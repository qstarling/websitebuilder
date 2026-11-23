import { createHash } from 'node:crypto';
import { request as httpRequest, createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { HostStore, createHost } from '@portfolio-blog/host';
import { run } from './index.js';

const TOKEN = 'cli-test-token';
let dir: string;
let server: Server;
let port: number;
let api: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-cli-deploy-'));
  const store = await HostStore.open(join(dir, 'host'));
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const host = createHost({ store, sitesUrl: `http://localhost:${port}`, allowedOrigins: [], token: TOKEN });
  server.on('request', host.handle);
  api = `http://127.0.0.1:${port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) }, out: () => out.join(''), err: () => err.join('') };
}

const env = { PB_HOST_TOKEN: TOKEN };

/** GETs `path` from the host as the site at `host` would be reached. */
function visit(host: string, path = '/'): Promise<{ status: number; text: string; robots?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const robots = res.headers['x-robots-tag'];
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), ...(typeof robots === 'string' ? { robots } : {}) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function writeDoc(title: string): Promise<string> {
  const doc = createEmptyDocument();
  const [first] = Object.values(doc.pages);
  doc.pages = { home: { ...first!, id: 'home', route: '/', title }, about: { ...first!, id: 'about', route: '/about', title: `${title} about` } };
  const path = join(dir, `${title}.json`);
  await writeFile(path, JSON.stringify(doc));
  return path;
}

const previewHost = (url: string) => new URL(url).host;

describe('pb deploy', () => {
  it('deploys a preview, promotes it, and rolls back', async () => {
    const first = capture();
    expect(await run(['deploy', await writeDoc('One'), '--site', 'blog', '--host', api, '--prod'], first.io, env)).toBe(0);
    expect(first.out()).toContain('Live at: http://blog.localhost:');
    const firstId = /as ([a-z2-7]{12})/.exec(first.out())![1]!;

    const second = capture();
    expect(await run(['deploy', await writeDoc('Two'), '--site', 'blog', '--host', api], second.io, env)).toBe(0);
    const secondId = /as ([a-z2-7]{12})/.exec(second.out())![1]!;
    expect(second.out()).toContain(`Make it live with: pb promote ${secondId} --site blog`);
    const preview = /Preview: (\S+)/.exec(second.out())![1]!;

    const shown = await visit(previewHost(preview), '/about');
    expect(shown.text).toContain('<title>Two about</title>');
    expect(shown.robots).toBe('noindex, nofollow');
    expect((await visit('blog.localhost')).text).toContain('<title>One</title>');
    // The sitemap names the site's real address, not the preview's.
    expect((await visit(previewHost(preview), '/sitemap.xml')).text).toContain(`http://blog.localhost:${port}/about`);

    const promote = capture();
    expect(await run(['promote', secondId, '--site', 'blog', '--host', api], promote.io, env)).toBe(0);
    expect(promote.out()).toContain(`blog now serves ${secondId}`);
    expect((await visit('blog.localhost')).text).toContain('<title>Two</title>');

    const list = capture();
    expect(await run(['deploys', '--site', 'blog', '--host', api], list.io, env)).toBe(0);
    expect(list.out().split('\n')[0]).toMatch(new RegExp(`^${secondId} .* live `));
    expect(list.out()).toContain(`${firstId} `);

    expect(await run(['promote', firstId, '--site', 'blog', '--host', api], capture().io, env)).toBe(0);
    expect((await visit('blog.localhost')).text).toContain('<title>One</title>');
  });

  it('uploads only changed files', async () => {
    const doc = await writeDoc('Same');
    expect(await run(['deploy', doc, '--site', 'blog', '--host', api], capture().io, env)).toBe(0);
    const again = capture();
    expect(await run(['deploy', doc, '--site', 'blog', '--host', api], again.io, env)).toBe(0);
    expect(again.out()).toMatch(/\(\d+ files, 0 uploaded\)/);
  });

  it('reads the host from $PB_HOST_URL', async () => {
    const c = capture();
    expect(await run(['deploys', '--site', 'blog'], c.io, { ...env, PB_HOST_URL: api })).toBe(0);
    expect(c.out()).toContain('blog has no deploys yet.');
  });

  it('bundles the images into the deploy', async () => {
    const store = join(dir, 'asset-store');
    await mkdir(join(store, 'files'), { recursive: true });
    const bytes = Buffer.from('pixels');
    const file = `hero-320w.${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.jpg`;
    await writeFile(join(store, 'files', file), bytes);
    const path = await writeDoc('Pics');
    const doc = JSON.parse(await readFile(path, 'utf8'));
    const variant = { url: `http://127.0.0.1:8787/files/${file}`, file, mimeType: 'image/jpeg', width: 320, height: 160 };
    doc.assets = { 'img-hero': { id: 'img-hero', type: 'image', url: variant.url, mimeType: 'image/jpeg', variants: [variant] } };
    doc.nodes = { pic: { id: 'pic', type: 'image', parentId: 'home', properties: { assetId: 'img-hero', alt: 'Hero' } } };
    await writeFile(path, JSON.stringify(doc));
    const c = capture();
    expect(await run(['deploy', path, '--site', 'pics', '--host', api, '--asset-store', store, '--prod'], c.io, env)).toBe(0);
    expect((await visit('pics.localhost', `/assets/${file}`)).text).toBe('pixels');
    expect((await visit('pics.localhost')).text).toContain(`/assets/${file}`);
  });

  it('fails without the token, and deploys nothing', async () => {
    const c = capture();
    expect(await run(['deploy', await writeDoc('One'), '--site', 'blog', '--host', api], c.io, {})).toBe(1);
    expect(c.err()).toContain('needs its deploy token');
  });

  it('refuses a site address with a path, since the host serves sites at the root', async () => {
    const c = capture();
    expect(await run(['deploy', await writeDoc('One'), '--site', 'blog', '--host', api, '--site-url', 'https://example.com/blog'], c.io, env)).toBe(1);
    expect(c.err()).toContain('cannot have a path');
    const list = capture();
    await run(['deploys', '--site', 'blog', '--host', api], list.io, env);
    expect(list.out()).toContain('no deploys yet');
  });

  it('says when the host is not running', async () => {
    const c = capture();
    expect(await run(['deploys', '--site', 'blog', '--host', 'http://127.0.0.1:1'], c.io, env)).toBe(1);
    expect(c.err()).toContain('Could not reach the host');
  });

  it.each([
    [['deploy', 'a.json'], 'Missing --site'],
    [['deploy', 'a.json', '--site', 'Bad Name'], 'not a valid site name'],
    [['deploy', '--site', 'blog'], 'Expected exactly one document'],
    [['deploy', 'a.json', '--site', 'blog', '--host', 'nope'], 'not an http(s) address'],
    [['deploy', 'a.json', '--site', 'blog', '--out', 'x'], '--out is not an option of "pb deploy"'],
    [['deploy', 'a.json', '--site', 'blog', '--link-assets', '--asset-store', 's'], 'cannot be used together'],
    [['publish', 'a.json', '--out', 'x', '--prod'], '--prod is not an option of "pb publish"'],
    [['promote', '--site', 'blog'], 'Expected exactly one deploy id'],
    [['deploys', 'x', '--site', 'blog'], 'takes no arguments'],
  ])('exits 2 for %j', async (argv, message) => {
    const c = capture();
    expect(await run(argv, c.io, env)).toBe(2);
    expect(c.err()).toContain(message);
  });
});
