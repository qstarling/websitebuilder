import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DeployError, deploySite, getSiteInfo, isSiteName, listDeploys, normalizeHostUrl, setProduction, toSiteName, type DeployFetcher } from './deploy.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const deployInfo = { id: 'abcdefghijkl', site: 'blog', status: 'pending', createdAt: '2026-01-01T00:00:00Z', fileCount: 2, bytes: 5, previewUrl: 'http://abcdefghijkl--blog.localhost:8790', production: false };

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

/** A fetcher that answers from `handler` and records every call. */
function fake(handler: (call: Call) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetcher: DeployFetcher = async (url, init) => {
    const call = { url, ...init };
    calls.push(call);
    const { status = 200, body } = handler(call);
    return { ok: status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) };
  };
  return { fetcher, calls };
}

describe('deploySite', () => {
  it('sends the file list, uploads only what is missing, and finishes', async () => {
    const { fetcher, calls } = fake((call) => {
      if (call.url.endsWith('/deploys')) return { status: 201, body: { deploy: deployInfo, missing: [sha('new')] } };
      if (call.method === 'PUT') return { status: 204 };
      return { body: { deploy: { ...deployInfo, status: 'ready', production: true } } };
    });
    const progress: number[] = [];
    const result = await deploySite(
      { url: 'http://localhost:8790/', token: 'tok' },
      [{ path: 'index.html', content: 'old' }, { path: 'a.txt', content: new TextEncoder().encode('new') }],
      { site: 'blog', production: true, fetcher, onProgress: (done) => progress.push(done) },
    );
    expect(result.status).toBe('ready');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://localhost:8790/v1/sites/blog/deploys',
      `PUT http://localhost:8790/v1/sites/blog/deploys/abcdefghijkl/files/${sha('new')}`,
      'POST http://localhost:8790/v1/sites/blog/deploys/abcdefghijkl/finish',
    ]);
    expect(JSON.parse(calls[0]!.body as string)).toEqual({
      files: [{ path: 'index.html', sha256: sha('old'), size: 3 }, { path: 'a.txt', sha256: sha('new'), size: 3 }],
      production: true,
    });
    expect(new TextDecoder().decode(calls[1]!.body as Uint8Array)).toBe('new');
    for (const call of calls) {
      expect(call.headers.Authorization).toBe('Bearer tok');
      expect(call.headers['X-PB-Deploy']).toBe('1');
    }
    expect(progress).toEqual([1]);
  });

  it('refuses a host that asks for files the site does not have', async () => {
    const { fetcher } = fake(() => ({ status: 201, body: { deploy: deployInfo, missing: [sha('other')] } }));
    await expect(deploySite({ url: 'http://h' }, [{ path: 'index.html', content: 'x' }], { site: 'blog', fetcher })).rejects.toThrow('not part of this site');
  });

  it('turns failures into messages', async () => {
    const answer = (status: number, body?: unknown) => fake(() => ({ status, body })).fetcher;
    const files = [{ path: 'index.html', content: 'x' }];
    await expect(deploySite({ url: 'http://h' }, files, { site: 'blog', fetcher: answer(401) })).rejects.toThrow('needs its deploy token');
    await expect(deploySite({ url: 'http://h' }, files, { site: 'blog', fetcher: answer(400, { error: { code: 'bad-path', message: 'Cannot deploy x.' } }) })).rejects.toMatchObject({
      message: 'Cannot deploy x.',
      status: 400,
      code: 'bad-path',
    });
    await expect(deploySite({ url: 'http://h' }, files, { site: 'blog', fetcher: answer(502) })).rejects.toThrow('The host answered 502.');
    const down: DeployFetcher = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(deploySite({ url: 'http://h:1' }, files, { site: 'blog', fetcher: down })).rejects.toThrow('Could not reach the host at http://h:1');
    await expect(deploySite({ url: 'ftp://h' }, files, { site: 'blog', fetcher: down })).rejects.toThrow('not an http(s) address');
    await expect(deploySite({ url: 'http://h' }, files, { site: 'Bad Name', fetcher: down })).rejects.toBeInstanceOf(DeployError);
  });

  it('sends no token header when there is none', async () => {
    const { fetcher, calls } = fake(() => ({ body: { site: 'blog', productionUrl: 'http://blog.localhost:8790', production: null } }));
    const info = await getSiteInfo({ url: 'http://h', token: '' }, 'blog', fetcher);
    expect(info).toEqual({ site: 'blog', productionUrl: 'http://blog.localhost:8790', production: null });
    expect(calls[0]!.headers).toEqual({});
  });
});

describe('the other calls', () => {
  it('list deploys and set production', async () => {
    const { fetcher, calls } = fake((call) =>
      call.method === 'GET' ? { body: { deploys: [deployInfo] } } : { body: { site: 'blog', productionUrl: 'http://x', production: { ...deployInfo, production: true } } },
    );
    expect((await listDeploys({ url: 'http://h' }, 'blog', fetcher))[0]!.id).toBe('abcdefghijkl');
    expect((await setProduction({ url: 'http://h' }, 'blog', 'abcdefghijkl', fetcher)).production?.production).toBe(true);
    expect(JSON.parse(calls[1]!.body as string)).toEqual({ deploy: 'abcdefghijkl' });
  });
});

describe('site names', () => {
  it('makes one from a project name', () => {
    expect(toSiteName('My Portfolio!')).toBe('my-portfolio');
    expect(toSiteName('Café — 2026')).toBe('cafe-2026');
    expect(toSiteName('***')).toBe('site');
    expect(toSiteName('a'.repeat(48) + ' b')).toBe('a'.repeat(48));
    for (const name of ['My Portfolio!', 'x'.repeat(80), '--a--b--']) expect(isSiteName(toSiteName(name))).toBe(true);
  });

  it('normalizes host addresses', () => {
    expect(normalizeHostUrl(' http://localhost:8790/ ')).toBe('http://localhost:8790');
    expect(normalizeHostUrl('localhost:8790')).toBeNull();
    expect(normalizeHostUrl('http://user@host')).toBeNull();
  });
});
