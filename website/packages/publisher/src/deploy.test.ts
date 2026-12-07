import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DeployError, deploySite, getSiteInfo, isSiteName, listDeploys, normalizeHostUrl, renewingToken, setProduction, toSiteName, type DeployFetcher } from './deploy.js';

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

describe('deploy tokens from a source', () => {
  const files = [{ path: 'index.html', content: 'one' }, { path: 'b.txt', content: 'two' }, { path: 'c.txt', content: 'three' }];
  const expired = { status: 401, body: { error: { code: 'token-expired', message: 'The deploy token has expired.' } } };

  it('asks once, shares the token, and replaces an expired one once mid-deploy', async () => {
    let issued = 0;
    const source = async () => `token-${++issued}`;
    const { fetcher, calls } = fake((call) => {
      // The first token expires while the files upload.
      if (call.method === 'PUT' && call.headers.Authorization === 'Bearer token-1') return expired;
      if (call.url.endsWith('/deploys')) return { status: 201, body: { deploy: deployInfo, missing: [sha('one'), sha('two'), sha('three')] } };
      if (call.method === 'PUT') return { status: 204 };
      return { body: { deploy: { ...deployInfo, status: 'ready' } } };
    });
    const result = await deploySite({ url: 'http://h', token: source }, files, { site: 'blog', fetcher, concurrency: 3 });
    expect(result.status).toBe('ready');
    // Three uploads failed together with token-1: one new token for all of them.
    expect(issued).toBe(2);
    const puts = calls.filter((call) => call.method === 'PUT');
    expect(puts.filter((call) => call.headers.Authorization === 'Bearer token-2')).toHaveLength(3);
    expect(calls.at(-1)!.headers.Authorization).toBe('Bearer token-2');
  });

  it('asks once for a fresh token when the host no longer lists the key a token was signed with', async () => {
    // After a key rotation, pb-host answers a token of a key it no longer lists (unknown-key) as token-expired.
    let issued = 0;
    const source = async () => `token-${++issued}`;
    const { fetcher, calls } = fake((call) =>
      call.headers.Authorization === 'Bearer token-1' ? expired : { body: { site: 'blog', productionUrl: 'http://blog', production: null } });
    expect((await getSiteInfo({ url: 'http://h', token: source }, 'blog', fetcher)).site).toBe('blog');
    expect(issued).toBe(2);
    expect(calls.map((call) => call.headers.Authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
  });

  it('gives up when the new token is refused too, and on other refusals at once', async () => {
    let issued = 0;
    const source = async () => `token-${++issued}`;
    const always = fake(() => expired);
    await expect(getSiteInfo({ url: 'http://h', token: source }, 'blog', always.fetcher)).rejects.toMatchObject({ code: 'token-expired', status: 401 });
    expect(always.calls).toHaveLength(2);
    for (const [status, code, text] of [[401, 'token-invalid', '--deploy-keys'], [403, 'wrong-site', 'not for this site'], [401, undefined, 'PB_HOST_TOKEN']] as const) {
      const refused = fake(() => ({ status, body: { error: { code, message: 'not for this site' } } }));
      const before = issued;
      await expect(listDeploys({ url: 'http://h', token: source }, 'blog', refused.fetcher)).rejects.toThrow(text);
      expect(issued - before).toBe(1);
    }
  });

  it('reports a source that fails, and asks again next time', async () => {
    let attempts = 0;
    const source = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('the account server is down');
      if (attempts === 2) throw new DeployError('Sign in again.');
      return 'ok-token';
    };
    const { fetcher } = fake(() => ({ body: { site: 'blog', productionUrl: 'http://blog', production: null } }));
    const target = { url: 'http://h', token: source };
    await expect(getSiteInfo(target, 'blog', fetcher)).rejects.toThrow('Could not get a deploy token: the account server is down');
    await expect(getSiteInfo(target, 'blog', fetcher)).rejects.toThrow('Sign in again.');
    expect((await getSiteInfo(target, 'blog', fetcher)).site).toBe('blog');
  });

  it('renewingToken keeps one token until that one is said to have expired', async () => {
    let issued = 0;
    const source = renewingToken('t0', async () => `t${++issued}`);
    expect(await source()).toBe('t0');
    expect(await source('older')).toBe('t0');
    expect(await source('t0')).toBe('t1');
    expect(await source()).toBe('t1');
    expect(issued).toBe(1);
  });
});
