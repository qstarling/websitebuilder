import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDomainMap, type DomainMap } from './domain-map.js';
import { DEFAULT_CSP } from './headers.js';
import { HostStore } from './store.js';
import { createHost, hostName, type HostConfig } from './server.js';
import { TOKEN, deployTo, serveOnce, sha256, startTestHost, tempDir, testSigner, type TestHost } from './test/helpers.js';

let t: TestHost;
beforeEach(async () => {
  t = await startTestHost({ customDomains: { 'www.example.com': 'blog' } });
});
afterEach(() => t.close());

const site = {
  'index.html': '<h1>home</h1>',
  'about/index.html': '<h1>about</h1>',
  '404.html': '<h1>lost</h1>',
  'feed.xml': '<rss/>',
  'assets/hero-640w.0123456789ab.avif': 'AVIF',
  'robots.txt': 'User-agent: *\nAllow: /\n',
};

describe('serving sites', () => {
  it('serves a preview at its own address, and nothing at the site address until it goes live', async () => {
    const deploy = await t.deploy('blog', site);
    expect(deploy.previewUrl).toBe(`http://${deploy.id}--blog.localhost:8790`);
    expect(deploy.production).toBe(false);
    const preview = `${deploy.id}--blog.localhost:8790`;
    const home = await t.request('GET', '/', { host: preview });
    expect(home.status).toBe(200);
    expect(home.text).toBe('<h1>home</h1>');
    expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(home.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect((await t.request('GET', '/', { host: 'blog.localhost:8790' })).status).toBe(404);
  });

  it('serves production once promoted, and rolls back', async () => {
    const v1 = await t.deploy('blog', { ...site, 'index.html': 'v1' }, true);
    expect(v1.production).toBe(true);
    const v2 = await t.deploy('blog', { ...site, 'index.html': 'v2' });
    const live = () => t.request('GET', '/', { host: 'blog.localhost' }).then((r) => r.text);
    expect(await live()).toBe('v1');
    const promoted = await t.api('POST', '/v1/sites/blog/production', { deploy: v2.id });
    expect(promoted.status).toBe(200);
    expect(promoted.json().production.id).toBe(v2.id);
    expect(await live()).toBe('v2');
    await t.api('POST', '/v1/sites/blog/production', { deploy: v1.id });
    expect(await live()).toBe('v1');
    // Production has no noindex, and keeps its own robots.txt.
    const robots = await t.request('GET', '/robots.txt', { host: 'blog.localhost' });
    expect(robots.text).toContain('Allow: /');
    expect(robots.headers['x-robots-tag']).toBeUndefined();
  });

  it('tells search engines to stay off previews', async () => {
    const deploy = await t.deploy('blog', site);
    const robots = await t.request('GET', '/robots.txt', { host: `${deploy.id}--blog.localhost` });
    expect(robots.text).toBe('User-agent: *\nDisallow: /\n');
  });

  it('finds folders\' index pages, serves 404.html for unknown paths, and types files by extension', async () => {
    await t.deploy('blog', site, true);
    const get = (path: string) => t.request('GET', path, { host: 'blog.localhost' });
    expect((await get('/about')).text).toBe('<h1>about</h1>');
    expect((await get('/about/')).text).toBe('<h1>about</h1>');
    expect((await get('/about/index.html')).text).toBe('<h1>about</h1>');
    expect((await get('/about?x=1')).text).toBe('<h1>about</h1>');
    const missing = await get('/nope');
    expect(missing.status).toBe(404);
    expect(missing.text).toBe('<h1>lost</h1>');
    expect((await get('/feed.xml')).headers['content-type']).toBe('application/xml; charset=utf-8');
    const asset = await get('/assets/hero-640w.0123456789ab.avif');
    expect(asset.headers['content-type']).toBe('image/avif');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await get('/')).headers['cache-control']).toBe('public, max-age=0, must-revalidate');
  });

  it('serves a file whose extension names an Object property as application/octet-stream', async () => {
    await t.deploy('blog', { ...site, 'file.constructor': 'c', 'file.__proto__': 'p', 'file.toString': 's' }, true);
    for (const [path, text] of [['/file.constructor', 'c'], ['/file.__proto__', 'p'], ['/file.toString', 's']]) {
      const res = await t.request('GET', path, { host: 'blog.localhost' });
      expect([res.status, res.text, res.headers['content-type']]).toEqual([200, text, 'application/octet-stream']);
    }
  });

  it('never leaves the deploy\'s own files', async () => {
    await t.deploy('blog', site, true);
    for (const path of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fstore.json', '/about/%2e%2e/index.html', '/%00', '/%E0%A4%A']) {
      const response = await t.request('GET', path, { host: 'blog.localhost' });
      expect([400, 404]).toContain(response.status);
      expect(response.text).not.toContain('root:');
    }
  });

  it('answers HEAD and conditional requests', async () => {
    await t.deploy('blog', site, true);
    const head = await t.request('HEAD', '/', { host: 'blog.localhost' });
    expect(head.status).toBe(200);
    expect(head.text).toBe('');
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(site['index.html'])));
    const etag = head.headers.etag as string;
    expect(etag).toBe(`"${sha256(site['index.html'])}"`);
    expect((await t.request('GET', '/', { host: 'blog.localhost', headers: { 'if-none-match': etag } })).status).toBe(304);
    expect((await t.request('POST', '/', { host: 'blog.localhost' })).status).toBe(405);
  });

  it('serves production at a custom domain', async () => {
    await t.deploy('blog', site, true);
    expect((await t.request('GET', '/about', { host: 'www.example.com' })).text).toBe('<h1>about</h1>');
    expect((await t.api('GET', '/v1/sites/blog')).json().productionUrl).toBe('http://www.example.com');
  });

  it('refuses host names it does not serve', async () => {
    for (const host of ['evil.example', 'a.b.localhost', 'Bad_Name.localhost', 'zzzzzzzzzzzz--x--y.localhost', 'short--blog.localhost']) {
      expect((await t.request('GET', '/', { host })).status).toBe(421);
    }
  });

  it('does not serve an unfinished deploy, or one of another site', async () => {
    const other = await t.deploy('other', site);
    expect((await t.request('GET', '/', { host: `${other.id}--blog.localhost` })).status).toBe(404);
    const started = await t.api('POST', '/v1/sites/blog/deploys', { files: [{ path: 'index.html', sha256: sha256('new'), size: 3 }] });
    const id = started.json().deploy.id;
    expect((await t.request('GET', '/', { host: `${id}--blog.localhost` })).status).toBe(404);
  });
});

describe('security headers', () => {
  const policy = (name: string) => `default-src 'none'; script-src 'self'${name === '3d' ? " 'wasm-unsafe-eval'" : ''}; upgrade-insecure-requests`;
  const pages = {
    ...site,
    'scene/index.html': '<h1>3D</h1>',
    'scene/worker.js': 'onmessage = () => {};',
    _headers: [
      '# from the publisher',
      '/',
      `  Content-Security-Policy: ${policy('text')}`,
      '  Set-Cookie: session=1; Domain=localhost',
      '/scene/',
      `  content-security-policy: ${policy('3d')}`,
      '/404.html',
      `  Content-Security-Policy: ${policy('text')}`,
      '/*',
      '  Access-Control-Allow-Origin: *',
      '/gone/',
      `  Content-Security-Policy: ${policy('text')}`,
      '/scene/worker.js',
      `  Content-Security-Policy: ${policy('text')}`,
      '',
    ].join('\n'),
  };

  it('sends each page its policy from _headers, drops every other header, and never serves the file', async () => {
    const deploy = await t.deploy('blog', pages, true);
    expect(deploy.warnings).toEqual([
      '_headers line 4: the header "Set-Cookie" is not sent; the host takes only Content-Security-Policy from _headers.',
      '_headers line 9: only exact paths are used, not "/*".',
      '_headers line 11: no file of the deploy is served at /gone/.',
    ]);
    const csp = async (path: string, host = 'blog.localhost') => (await t.request('GET', path, { host })).headers['content-security-policy'];
    // Over plain http, without the upgrade to https.
    expect(await csp('/')).toBe("default-src 'none'; script-src 'self'");
    expect(await csp('/scene')).toBe("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'");
    expect(await csp('/scene/', `${deploy.id}--blog.localhost`)).toBe("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'");
    expect(await csp('/nope')).toBe("default-src 'none'; script-src 'self'");
    // Pages _headers does not name, and other files, get the host's default.
    expect(await csp('/about/')).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(await csp('/feed.xml')).toContain("default-src 'none'");
    // A policy for a file that is not a page is not sent: the worker keeps the host's.
    expect(await csp('/scene/worker.js')).toContain("script-src 'self' 'wasm-unsafe-eval'; style-src");
    const home = await t.request('GET', '/', { host: 'blog.localhost' });
    expect(home.headers['set-cookie']).toBeUndefined();
    expect(home.headers['access-control-allow-origin']).toBeUndefined();
    expect(home.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(home.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(home.headers['permissions-policy']).toContain('camera=()');
    expect(home.headers['strict-transport-security']).toBeUndefined();
    const hidden = await t.request('GET', '/_headers', { host: 'blog.localhost' });
    expect(hidden.status).toBe(404);
    expect(hidden.text).toBe('<h1>lost</h1>');
  });

  it('falls back to the default for a deploy finished before the host read _headers', async () => {
    const deploy = await t.deploy('blog', pages, true);
    const path = join(t.root, 'sites', 'blog', 'deploys', `${deploy.id}.json`);
    const { headers: _headers, warnings: _warnings, linkedFiles: _linked, ...old } = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify(old));
    const fresh = await HostStore.open(t.root);
    const host = createHost({ store: fresh, sitesUrl: 'http://localhost:8790', allowedOrigins: [], token: TOKEN });
    const res = await serveOnce(host, '/', 'blog.localhost');
    expect(res.headers['content-security-policy']).toContain("'wasm-unsafe-eval'");
  });

  it('sends HSTS only for https sites, and the policies as written; --csp default and off', async () => {
    const root = await tempDir();
    try {
      const store = await HostStore.open(root);
      await deployTo(store, 'blog', pages, { production: true });
      const csp = (config: Partial<HostConfig>) => serveOnce(createHost({ store, sitesUrl: 'https://sites.example', allowedOrigins: [], token: TOKEN, ...config }), '/', 'blog.sites.example');
      const https = await csp({});
      expect(https.headers['strict-transport-security']).toBe('max-age=31536000');
      expect(https.headers['content-security-policy']).toBe(policy('text'));
      expect((await csp({ hstsMaxAge: 0 })).headers['strict-transport-security']).toBeUndefined();
      expect((await csp({ csp: 'default' })).headers['content-security-policy']).toBe(DEFAULT_CSP);
      expect((await csp({ csp: 'off' })).headers['content-security-policy']).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the linked files', () => {
  it('lists the asset files every kept deploy links, for pb-api with its gc token, and only at the host\'s own names', async () => {
    const signer = testSigner();
    const gc = signer.token({ sub: 'pb-api', act: ['gc'] });
    const shared = await startTestHost({ deployKeys: signer.keys });
    try {
      await shared.deploy('blog', { 'index.html': '<img srcset="https://assets.example/files/hero-640w.0123456789ab.avif 640w">', 'about/index.html': 'none' }, true);
      await shared.deploy('blog', { 'index.html': '<a href="/files/cube.ba9876543210.glb">', 'feed.xml': 'hero-640w.0123456789ab.avif' });
      await deployTo(shared.store, 'other', { 'app.js': 'load("logo-320w.aaaaaaaaaaaa.png")', 'x.png': 'pic-320w.bbbbbbbbbbbb.png' }, { finish: false });
      // A deploy token's user is recorded as the deploy's deployer, with when the token was issued.
      const issuedAt = '2026-01-02T03:04:05.000Z';
      const iat = Date.parse(issuedAt) / 1000;
      const byAlice = await shared.deploy('blog', { 'index.html': '<img src="/files/alice-320w.cccccccccccc.webp">' }, false, signer.token({ site: 'blog', iat, nbf: iat }));
      expect(await shared.store.getDeploy('blog', byAlice.id)).toMatchObject({ deployer: 'usr_alice', deployerTokenIssuedAt: issuedAt });
      const files = (host = 'localhost:8790', token = gc) =>
        shared.request('GET', '/v1/admin/linked-files', { host, headers: { authorization: `Bearer ${token}` } });
      // In all, and by site: pb-api counts each site's for its members' and deployers' assets alone, and those of
      // deploys without a deployer (here the legacy token's) for everyone's.
      expect((await files()).json()).toEqual({
        files: ['alice-320w.cccccccccccc.webp', 'cube.ba9876543210.glb', 'hero-640w.0123456789ab.avif', 'logo-320w.aaaaaaaaaaaa.png'],
        sites: {
          blog: {
            files: ['alice-320w.cccccccccccc.webp', 'cube.ba9876543210.glb', 'hero-640w.0123456789ab.avif'],
            deployers: ['usr_alice'],
            unscoped: ['cube.ba9876543210.glb', 'hero-640w.0123456789ab.avif'],
            byDeployer: { usr_alice: [{ at: byAlice.createdAt, issuedAt, files: ['alice-320w.cccccccccccc.webp'] }] },
          },
          other: { files: ['logo-320w.aaaaaaaaaaaa.png'], deployers: [], unscoped: ['logo-320w.aaaaaaaaaaaa.png'], byDeployer: {} },
        },
      });
      expect((await files('pb-host:8790')).status).toBe(200);
      expect((await files('localhost:8790', TOKEN)).status).toBe(401);
      // Only pb-api's own gc token: not a deploy token, not one for a site or with another action, not a user's.
      for (const claims of [{}, { site: 'blog', act: ['read', 'deploy'] }, { sub: 'pb-api', site: 'blog', act: ['gc'] },
        { sub: 'pb-api', act: ['gc', 'deploy'] }, { act: ['gc'] }]) {
        expect((await files('localhost:8790', signer.token(claims))).status).toBe(403);
      }
      expect((await files('localhost:8790', signer.token({ sub: 'pb-api', act: ['gc'], aud: 'pb-assets' }))).status).toBe(401);
      expect((await files('blog.localhost')).status).toBe(404);
      // The hold and its release: the same token, and only at the host's own names.
      const post = (route: string, host = 'localhost:8790', token = gc) =>
        shared.request('POST', route, { host, headers: { authorization: `Bearer ${token}` } });
      // Sites are read-only.
      expect((await post('/v1/admin/linked-files/hold', 'blog.localhost')).status).toBe(405);
      expect((await post('/v1/admin/linked-files/hold', 'localhost:8790', TOKEN)).status).toBe(401);
      expect((await post('/v1/admin/linked-files/release?hold=x', 'localhost:8790', TOKEN)).status).toBe(401);
      expect((await post('/v1/admin/linked-files/hold', 'localhost:8790', signer.token({}))).status).toBe(403);
      const held = await post('/v1/admin/linked-files/hold', 'pb-host:8790');
      expect(held.status).toBe(200);
      const { files: heldFiles, sites: heldSites, hold } = held.json() as { files: string[]; sites: object; hold: string };
      expect({ files: heldFiles, sites: heldSites }).toEqual((await files()).json());
      expect(hold).toMatch(/^[\w-]{8,}$/);
      const finish = deployTo(shared.store, 'other', { 'index.html': 'later' });
      const waited = await Promise.race([finish.then(() => 'finished'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 150))]);
      expect(waited).toBe('waiting');
      expect((await post('/v1/admin/linked-files/release?hold=other')).json()).toEqual({});
      expect((await post(`/v1/admin/linked-files/release?hold=${hold}`, 'pb-host:8790')).json()).toEqual({});
      await finish;
    } finally {
      await shared.close();
    }
    // Without deploy keys there is no such route.
    expect((await t.request('GET', '/v1/admin/linked-files', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
    expect((await t.request('POST', '/v1/admin/linked-files/hold', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
  });
});

describe('the deploy API', () => {
  it('needs the token', async () => {
    expect((await t.request('GET', '/v1/sites/blog')).status).toBe(401);
    expect((await t.request('GET', '/v1/sites/blog', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await t.request('GET', '/v1/sites/blog', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
  });

  it('needs the deploy header to change anything', async () => {
    const response = await t.request('POST', '/v1/sites/blog/deploys', {
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ path: 'index.html', sha256: sha256('x'), size: 1 }] }),
    });
    expect(response.status).toBe(403);
    expect(response.json().error.code).toBe('missing-deploy-header');
  });

  it('allows only the editor\'s origin from a browser', async () => {
    const headers = { authorization: `Bearer ${TOKEN}`, 'x-pb-deploy': '1' };
    const evil = await t.request('GET', '/v1/sites/blog', { headers: { ...headers, origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    const editor = await t.request('GET', '/v1/sites/blog', { headers: { ...headers, origin: 'http://localhost:5173' } });
    expect(editor.status).toBe(200);
    expect(editor.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const preflight = await t.request('OPTIONS', '/v1/sites/blog/deploys', { headers: { origin: 'http://localhost:5173' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toContain('X-PB-Deploy');
    // A deployed site's own pages cannot call the API either.
    const fromSite = await t.request('GET', '/v1/sites/blog', { headers: { ...headers, origin: 'http://blog.localhost:8790' } });
    expect(fromSite.status).toBe(403);
  });

  it('is not reachable at a site\'s address', async () => {
    await t.deploy('blog', site, true);
    const response = await t.request('GET', '/v1/sites/blog', { host: 'blog.localhost', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(404);
    expect(response.text).toBe('<h1>lost</h1>');
  });

  it('reports the site and lists its deploys', async () => {
    const empty = (await t.api('GET', '/v1/sites/blog')).json();
    expect(empty).toEqual({ site: 'blog', productionUrl: 'http://www.example.com', production: null });
    const a = await t.deploy('blog', site, true);
    const b = await t.deploy('blog', { ...site, 'index.html': 'b' });
    const { deploys } = (await t.api('GET', '/v1/sites/blog/deploys')).json();
    expect(deploys.map((d: any) => [d.id, d.production, d.status])).toEqual([[b.id, false, 'ready'], [a.id, true, 'ready']]);
    expect(deploys[0].fileCount).toBe(Object.keys(site).length);
  });

  it('uploads only what the host does not have', async () => {
    await t.deploy('blog', site);
    const files = Object.entries({ ...site, 'new.txt': 'new' }).map(([path, content]) => ({ path, sha256: sha256(content), size: Buffer.byteLength(content) }));
    const started = (await t.api('POST', '/v1/sites/blog/deploys', { files })).json();
    expect(started.missing).toEqual([sha256('new')]);
  });

  it('explains what is wrong with a deploy', async () => {
    const bad = await t.api('POST', '/v1/sites/blog/deploys', { files: [{ path: '../x', sha256: sha256('x'), size: 1 }] });
    expect(bad.status).toBe(400);
    expect(bad.json().error.code).toBe('bad-path');
    expect((await t.api('POST', '/v1/sites/Bad..Name/deploys', { files: [] })).json().error.code).toBe('bad-site');
    const started = (await t.api('POST', '/v1/sites/blog/deploys', { files: [{ path: 'index.html', sha256: sha256('x'), size: 1 }] })).json();
    const finish = await t.api('POST', `/v1/sites/blog/deploys/${started.deploy.id}/finish`, {});
    expect(finish.status).toBe(409);
    expect(finish.json().error.missing).toEqual([sha256('x')]);
    const notJson = await t.request('POST', '/v1/sites/blog/deploys', { headers: { authorization: `Bearer ${TOKEN}`, 'x-pb-deploy': '1' }, body: '{' });
    expect(notJson.json().error.code).toBe('bad-request');
    expect((await t.api('POST', '/v1/sites/blog/production', { deploy: 'nope' })).status).toBe(400);
    expect((await t.api('POST', '/v1/sites/blog/production', { deploy: 'aaaaaaaaaaaa' })).status).toBe(404);
  });

  it('refuses an oversized file before reading it', async () => {
    await t.close();
    t = await startTestHost({}, { maxFileBytes: 4 });
    const started = (await t.api('POST', '/v1/sites/blog/deploys', { files: [{ path: 'a', sha256: sha256('1234'), size: 4 }] })).json();
    const put = await t.request('PUT', `/v1/sites/blog/deploys/${started.deploy.id}/files/${sha256('1234')}`, {
      headers: { authorization: `Bearer ${TOKEN}`, 'x-pb-deploy': '1' },
      body: '123456',
    });
    expect(put.status).toBe(413);
  });

  it('caps JSON bodies', async () => {
    await t.close();
    t = await startTestHost({ maxJsonBytes: 100 });
    const response = await t.api('POST', '/v1/sites/blog/deploys', { files: Array.from({ length: 20 }, (_, i) => ({ path: `f${i}`, sha256: sha256('x'), size: 1 })) });
    expect(response.status).toBe(413);
  });

  it('answers health checks without the token', async () => {
    expect((await t.request('GET', '/healthz')).text).toBe('ok\n');
  });
});

describe('addresses', () => {
  it('reads host names from Host headers', () => {
    expect(hostName('Blog.Localhost:8790')).toBe('blog.localhost');
    expect(hostName('example.com.')).toBe('example.com');
    expect(hostName('[::1]:80')).toBe('::1');
    expect(hostName(undefined)).toBe('');
  });

  it('can put the API and the sites on different domains', async () => {
    const store = await HostStore.open(await tempDir());
    const host = createHost({ store, sitesUrl: 'https://pbsites.example', apiUrl: 'https://deploy.example.com', allowedOrigins: [] });
    expect(host.productionUrl('blog')).toBe('https://blog.pbsites.example');
    expect(host.previewUrl('blog', 'abcdefghijkl')).toBe('https://abcdefghijkl--blog.pbsites.example');
  });

  it('refuses configurations that would not work', async () => {
    const store = await HostStore.open(await tempDir());
    const make = (sitesUrl: string, extra: object = {}) => () => createHost({ store, sitesUrl, allowedOrigins: [], ...extra });
    expect(make('http://127.0.0.1:8790')).toThrow('not an IP address');
    expect(make('ftp://example.com')).toThrow('http(s)');
    expect(make('https://example.com/sub')).toThrow('without a path');
    expect(make('https://sites.example', { customDomains: { 'x.sites.example': 'blog' } })).toThrow('overlaps');
    expect(make('https://sites.example', { customDomains: { 'www.example.com': 'Bad Name' } })).toThrow('not a valid site name');
    // An IP address or a name without a dot is one of the host's internal names, never a site's.
    expect(make('https://sites.example', { customDomains: { intranet: 'blog' } })).toThrow('internal');
    expect(make('https://sites.example', { customDomains: { '10.0.0.1': 'blog' } })).toThrow('internal');
  });
});

/** A domain map that a test changes, as pb-api's would between polls. */
function domainMap(...items: [string, string][]) {
  let map: DomainMap = parseDomainMap('{"items":[]}');
  const source = {
    current: () => map,
    reloadFailures: () => 2,
    set: (...next: [string, string][]) => {
      map = parseDomainMap(JSON.stringify({ items: next.map(([domain, site]) => ({ domain, site })) }));
    },
  };
  source.set(...items);
  return source;
}

describe('custom domains from pb-api', () => {
  const metrics = async () => (await t.api('GET', '/metrics')).text;

  it('serves a mapped domain until it leaves the map, with its first domain as the address', async () => {
    const domains = domainMap(['www.example.org', 'blog'], ['example.org', 'blog']);
    await t.close();
    t = await startTestHost({ domains });
    await t.deploy('blog', site, true);
    expect((await t.request('GET', '/about', { host: 'example.org' })).text).toBe('<h1>about</h1>');
    expect((await t.request('GET', '/', { host: 'www.example.org:443' })).status).toBe(200);
    expect((await t.api('GET', '/v1/sites/blog')).json().productionUrl).toBe('http://www.example.org');
    expect(t.host.productionUrl('other')).toBe('http://other.localhost:8790');

    domains.set(['example.org', 'blog']);
    expect((await t.request('GET', '/', { host: 'www.example.org' })).status).toBe(421);
    expect(t.host.productionUrl('blog')).toBe('http://example.org');
    expect(await metrics()).toContain('pb_host_domains 1\n');
    expect(await metrics()).toContain('pb_host_domains_reload_failures_total 2\n');
  });

  it('lets a static custom domain win, and skips entries that overlap the host\'s own names', async () => {
    const domains = domainMap(['www.example.com', 'other'], ['blog.localhost', 'other'], ['a.b.localhost', 'other'], ['example.net', 'other'], ['Bad.example', 'other']);
    await t.close();
    t = await startTestHost({ customDomains: { 'www.example.com': 'blog' }, domains });
    await t.deploy('blog', { 'index.html': 'blog' }, true);
    await t.deploy('other', { 'index.html': 'other' }, true);
    expect((await t.request('GET', '/', { host: 'www.example.com' })).text).toBe('blog');
    expect((await t.request('GET', '/', { host: 'example.net' })).text).toBe('other');
    expect((await t.request('GET', '/', { host: 'a.b.localhost' })).status).toBe(421);
    expect(t.host.productionUrl('blog')).toBe('http://www.example.com');
    expect(t.host.productionUrl('other')).toBe('http://example.net');
    // One bad name, one static conflict, two overlaps; counted once per map, however often it is used.
    expect(await metrics()).toContain('pb_host_domains_rejected_total 4\n');
    expect(await metrics()).toContain('pb_host_domains_rejected_total 4\n');
    domains.set(['blog.localhost', 'other']);
    expect((await t.request('GET', '/', { host: 'example.net' })).status).toBe(421);
    expect(await metrics()).toContain('pb_host_domains_rejected_total 5\n');
  });

  it('answers a TLS certificate\'s ask for the names it serves, and no others', async () => {
    await t.close();
    t = await startTestHost({ customDomains: { 'www.example.com': 'blog' }, domains: domainMap(['example.org', 'shop']) });
    const live = await t.deploy('live', site, true);
    await t.deploy('draft', site);
    const ask = async (domain: string | undefined, host = 'localhost:8790') =>
      (await t.request('GET', domain === undefined ? '/tls/ask' : `/tls/ask?domain=${encodeURIComponent(domain)}`, { host })).status;
    for (const host of ['localhost:8790', 'pb-host:8790', '10.1.2.3']) {
      expect(await ask('www.example.com', host)).toBe(200);
      expect(await ask('example.org', host)).toBe(200);
      expect(await ask('LIVE.localhost', host)).toBe(200);
    }
    expect(await ask('draft.localhost')).toBe(404);
    expect(await ask('missing.localhost')).toBe(404);
    expect(await ask(`${live.id}--live.localhost`)).toBe(404);
    expect(await ask('evil.example')).toBe(404);
    expect(await ask('localhost')).toBe(404);
    expect(await ask('pb-host')).toBe(404);
    expect(await ask(undefined)).toBe(404);
    // Not on a site's address.
    expect((await t.request('GET', '/tls/ask?domain=live.localhost', { host: 'live.localhost' })).status).toBe(404);
    expect(await metrics()).toContain('pb_host_tls_ask_total{answer="yes"} 9\n');
    expect(await metrics()).toContain('pb_host_tls_ask_total{answer="no"} 7\n');
  });

  it('answers only health checks, asks and metrics at an internal name or an IP address', async () => {
    await t.deploy('blog', site, true);
    for (const host of ['pb-host:8790', 'pb-host', '10.1.2.3:8790', '[fd00::1]:8790']) {
      expect((await t.request('GET', '/healthz', { host })).text).toBe('ok\n');
      expect((await t.request('GET', '/metrics', { host })).status).toBe(401);
      expect((await t.request('GET', '/metrics', { host, headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
      expect((await t.request('GET', '/v1/sites/blog', { host, headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
      expect((await t.request('GET', '/', { host })).status).toBe(404);
      expect((await t.request('POST', '/tls/ask?domain=blog.localhost', { host })).status).toBe(404);
    }
    expect(await metrics()).toMatch(/pb_host_http_requests_total\{route="internal",status="404"\} 12/);
  });
});
