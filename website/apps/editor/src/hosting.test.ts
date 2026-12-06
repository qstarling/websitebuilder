import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { HostStore, createHost } from '@portfolio-blog/host';
import { deployDocument, promoteDeploy, readHostSettings, readSiteName, writeHostSettings, writeSiteName } from './hosting.js';
import type { StorageLike } from './projects';
import { forgetPublishing } from './publish-keys';

const TOKEN = 'editor-test-token';
let dir: string;
let server: Server;
let port: number;
let settings: { url: string; token: string };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-editor-host-'));
  const store = await HostStore.open(dir);
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  server.on('request', createHost({ store, sitesUrl: `http://localhost:${port}`, allowedOrigins: [], token: TOKEN }).handle);
  settings = { url: `http://127.0.0.1:${port}`, token: TOKEN };
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

function visit(host: string, path = '/'): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });
}

const doc = (title: string) => {
  const d = createEmptyDocument();
  const [first] = Object.values(d.pages);
  d.pages = { home: { ...first!, id: 'home', route: '/', title } };
  return d;
};

describe('deployDocument', () => {
  it('deploys a preview, then makes it live', async () => {
    const statuses: string[] = [];
    const outcome = await deployDocument(doc('Hello'), { settings, site: 'blog', siteUrl: '', bundleImages: true, production: false, onStatus: (s) => statuses.push(s) });
    if (!outcome.ok) throw new Error(outcome.message);
    expect(outcome.deploy.production).toBe(false);
    expect(outcome.productionUrl).toBe(`http://blog.localhost:${port}`);
    expect(await visit(new URL(outcome.deploy.previewUrl).host)).toContain('<title>Hello</title>');
    expect(await visit('blog.localhost')).toContain('Nothing has been published');
    expect(statuses[0]).toBe('Asking the host…');

    const promoted = await promoteDeploy(settings, 'blog', outcome.deploy.id);
    expect(promoted).toEqual({ ok: true, productionUrl: `http://blog.localhost:${port}` });
    expect(await visit('blog.localhost')).toContain('<title>Hello</title>');
  });

  it('deploys live', async () => {
    const outcome = await deployDocument(doc('Live'), { settings, site: 'blog', siteUrl: 'https://www.example.com', bundleImages: true, production: true });
    expect(outcome.ok && outcome.deploy.production).toBe(true);
    // The dialog's own address is used for the sitemap.
    expect(await visit('blog.localhost', '/sitemap.xml')).toContain('https://www.example.com/');
  });

  it('explains what is wrong, and deploys nothing', async () => {
    const message = async (request: Partial<Parameters<typeof deployDocument>[1]>, d = doc('x')) => {
      const outcome = await deployDocument(d, { settings, site: 'blog', siteUrl: '', bundleImages: true, production: true, ...request });
      return outcome.ok ? '' : outcome.message;
    };
    expect(await message({ settings: { url: 'nope', token: '' } })).toContain("Set the host's address");
    expect(await message({ site: 'Not Valid' })).toContain('site name');
    expect(await message({ settings: { ...settings, token: '' } })).toContain('needs its deploy token');
    expect(await message({ siteUrl: 'https://example.com/blog' })).toContain('cannot have a path');
    expect(await message({ settings: { url: 'http://127.0.0.1:1', token: '' } })).toContain('Could not reach the host');
    const broken = doc('x');
    broken.pages.other = { ...broken.pages.home!, id: 'other' };
    expect(await message({}, broken)).toContain('cannot be published');
    expect(await visit('blog.localhost')).toContain('Nothing has been published');
  });

  it('refuses to promote with a bad address', async () => {
    expect(await promoteDeploy({ url: '', token: '' }, 'blog', 'abcdefghijkl')).toMatchObject({ ok: false });
    expect(await promoteDeploy(settings, 'blog', 'abcdefghijkl')).toEqual({ ok: false, message: 'There is no such deploy.' });
  });
});

describe('hosting settings', () => {
  it('remembers the host, and a site name per project', () => {
    const storage = memoryStorage();
    expect(readHostSettings(storage)).toEqual({ url: 'http://localhost:8790', token: '' });
    writeHostSettings(storage, { url: 'https://deploy.example.com', token: 't' });
    expect(readHostSettings(storage)).toEqual({ url: 'https://deploy.example.com', token: 't' });
    storage.data.set('portfolio-builder-host', '{broken');
    expect(readHostSettings(storage).url).toBe('http://localhost:8790');

    expect(readSiteName(storage, 'p1', 'My Portfolio')).toBe('my-portfolio');
    writeSiteName(storage, 'p1', 'folio');
    expect(readSiteName(storage, 'p1', 'My Portfolio')).toBe('folio');
    forgetPublishing(storage, 'p1');
    expect(readSiteName(storage, 'p1', 'My Portfolio')).toBe('my-portfolio');
  });
});
