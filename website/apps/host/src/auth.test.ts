import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main, parseServeArgs } from './cli.js';
import type { LogEntry } from './server.js';
import { TOKEN, sha256, startTestHost, tempDir, testSigner, type TestHost } from './test/helpers.js';

const signer = testSigner();
const hosts: TestHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

async function start(config: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost & { logs: LogEntry[] }> {
  const logs: LogEntry[] = [];
  const t = await startTestHost({ token: undefined, deployKeys: signer.keys, log: (entry) => logs.push(entry), ...config });
  hosts.push(t);
  return Object.assign(t, { logs });
}

/** An API request with a bearer token. */
function call(t: TestHost, token: string, method: string, path: string, body?: unknown, raw?: string) {
  return t.request(method, path, {
    headers: { authorization: `Bearer ${token}`, 'x-pb-deploy': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw !== undefined ? { body: raw } : {}),
  });
}

/** Starts a deploy of one page with `token`, uploads it, and returns the finish answer. */
async function deployWith(t: TestHost, token: string, site: string, production = false) {
  const page = `<h1>${site} ${Math.random()}</h1>`;
  const started = await call(t, token, 'POST', `/v1/sites/${site}/deploys`, { files: [{ path: 'index.html', sha256: sha256(page), size: page.length }], production });
  if (started.status !== 201) return { started, finished: null };
  const { deploy } = started.json();
  const put = await call(t, token, 'PUT', `/v1/sites/${site}/deploys/${deploy.id}/files/${sha256(page)}`, undefined, page);
  expect(put.status).toBe(204);
  return { started, finished: await call(t, token, 'POST', `/v1/sites/${site}/deploys/${deploy.id}/finish`, {}), id: deploy.id as string };
}

describe('deploy tokens', () => {
  it('deploy a preview to their own site, and nothing else', async () => {
    const t = await start();
    const token = signer.token({ site: 'blog', act: ['read', 'deploy'], sub: 'usr_alice', jti: 'jti-1' });
    const { finished } = await deployWith(t, token, 'blog');
    expect(finished!.status).toBe(200);
    expect(finished!.json().deploy.production).toBe(false);
    expect((await call(t, token, 'GET', '/v1/sites/blog')).status).toBe(200);
    expect((await call(t, token, 'GET', '/v1/sites/blog/deploys')).json().deploys).toHaveLength(1);

    // Another site: 403 wrong-site, before anything is read.
    const other = await call(t, token, 'GET', '/v1/sites/other');
    expect(other.status).toBe(403);
    expect(other.json().error.code).toBe('wrong-site');
    expect((await deployWith(t, token, 'other')).started.json().error.code).toBe('wrong-site');

    // Production needs promote: a production deploy, or a promotion, is refused after the body is read.
    const live = await deployWith(t, token, 'blog', true);
    expect(live.started.status).toBe(403);
    expect(live.started.json().error.code).toBe('not-allowed');
    const promote = await call(t, token, 'POST', '/v1/sites/blog/production', { deploy: 'abcdefghijkl' });
    expect(promote.json().error.code).toBe('not-allowed');

    // The logs name the user and the token's ID, never the token.
    const lines = t.logs.map((entry) => JSON.stringify(entry)).join('\n');
    expect(lines).not.toContain('pbdt1.');
    expect(t.logs.find((entry) => entry.msg === 'deploy ready')).toMatchObject({ auth: 'deploy-token', sub: 'usr_alice', jti: 'jti-1' });
    expect(t.logs.find((entry) => entry.msg === 'request' && entry.status === 403)).toMatchObject({ sub: 'usr_alice', jti: 'jti-1' });
    const metrics = await t.request('GET', '/metrics', { headers: { authorization: `Bearer ${token}` } });
    expect(metrics.status).toBe(401);
  });

  it('with promote, deploy to production and promote; read-only tokens only read', async () => {
    const t = await start();
    const owner = signer.token({ site: 'blog', act: ['read', 'deploy', 'promote'] });
    const first = await deployWith(t, owner, 'blog', true);
    expect(first.finished!.json().deploy.production).toBe(true);
    const second = await deployWith(t, owner, 'blog');
    const promoted = await call(t, owner, 'POST', '/v1/sites/blog/production', { deploy: second.id });
    expect(promoted.status).toBe(200);
    expect(promoted.json().production.id).toBe(second.id);

    const reader = signer.token({ site: 'blog', act: ['read'] });
    expect((await call(t, reader, 'GET', '/v1/sites/blog/deploys')).status).toBe(200);
    expect((await deployWith(t, reader, 'blog')).started.json().error.code).toBe('not-allowed');
    // A production deploy started with promote cannot be finished by a token without it.
    const deployer = signer.token({ site: 'blog', act: ['read', 'deploy'] });
    const page = 'live page';
    const started = await call(t, owner, 'POST', '/v1/sites/blog/deploys', { files: [{ path: 'index.html', sha256: sha256(page), size: page.length }], production: true });
    const { id } = started.json().deploy;
    await call(t, deployer, 'PUT', `/v1/sites/blog/deploys/${id}/files/${sha256(page)}`, undefined, page);
    const finish = await call(t, deployer, 'POST', `/v1/sites/blog/deploys/${id}/finish`, {});
    expect(finish.status).toBe(403);
    expect(finish.json().error.code).toBe('not-allowed');
  });

  it('refuse expired, early, foreign and broken tokens, and count why', async () => {
    let now = Date.now();
    const t = await start({ now: () => now });
    const token = signer.token({ site: 'blog' });
    expect((await call(t, token, 'GET', '/v1/sites/blog')).status).toBe(200);
    now += 16 * 60_000 + 61_000;
    const expired = await call(t, token, 'GET', '/v1/sites/blog');
    expect(expired.status).toBe(401);
    expect(expired.json().error.code).toBe('token-expired');
    now = Date.now();
    const cases: [string, string][] = [
      [signer.token({ site: 'blog', nbf: Math.floor(now / 1000) + 300 }), 'token-invalid'],
      [signer.token({ site: 'blog', aud: 'pb-assets' }), 'token-invalid'],
      // A key the host does not list answers as an expired token does, so clients ask for a new one.
      [testSigner().token({ site: 'blog' }), 'token-expired'],
      [signer.token({ site: 'blog', kid: 'another-key' }), 'token-expired'],
      [`${token.slice(0, -4)}AAAA`, 'token-invalid'],
      ['pbdt1.garbage', 'token-invalid'],
      ['', 'unauthorized'],
      ['not-a-deploy-token', 'unauthorized'],
    ];
    for (const [bad, code] of cases) {
      const answer = await call(t, bad, 'GET', '/v1/sites/blog');
      expect(answer.status, bad).toBe(401);
      expect(answer.json().error.code).toBe(code);
    }
    const metrics = await t.request('GET', '/metrics');
    expect(metrics.status).toBe(401);
  });

  it('serve metrics to the metrics token, and work beside the legacy token', async () => {
    const t = await start({ token: TOKEN, metricsToken: 'metrics-token' });
    const metrics = await t.request('GET', '/metrics', { headers: { authorization: 'Bearer metrics-token' } });
    expect(metrics.status).toBe(200);
    expect((await t.request('GET', '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    // The legacy token still reaches every site; a deploy token only its own.
    expect((await t.api('GET', '/v1/sites/anything')).status).toBe(200);
    expect(t.logs.at(-1)).toMatchObject({ auth: 'legacy-token' });
    expect((await call(t, signer.token({ site: 'blog' }), 'GET', '/v1/sites/blog')).status).toBe(200);
    expect((await call(t, signer.token({ site: 'blog' }), 'GET', '/v1/sites/other')).status).toBe(403);
    await t.request('GET', '/v1/sites/blog', { headers: { authorization: 'Bearer pbdt1.x.y' } });
    const text = (await t.request('GET', '/metrics', { headers: { authorization: 'Bearer metrics-token' } })).text;
    expect(text).toContain('pb_host_auth_failures_total{reason="wrong-site"} 1');
    expect(text).toContain('pb_host_auth_failures_total{reason="malformed"} 1');
  });

  it('are ignored when the host has no deploy keys', async () => {
    const t = await start({ token: TOKEN, deployKeys: undefined });
    const answer = await call(t, signer.token({ site: 'blog' }), 'GET', '/v1/sites/blog');
    expect(answer.status).toBe(401);
    expect(answer.json().error.code).toBe('unauthorized');
  });
});

describe('pb-host serve with deploy keys', () => {
  it('reads --deploy-keys or $PB_HOST_DEPLOY_KEYS, and listens beyond this computer with them', () => {
    const parsed = parseServeArgs(['serve', '--addr', '0.0.0.0:8790', '--deploy-keys', '/etc/pb/keys.json'], { PB_HOST_METRICS_TOKEN: ' m ' });
    expect(parsed.ok && parsed.options).toMatchObject({ deployKeys: '/etc/pb/keys.json', metricsToken: 'm' });
    const fromEnv = parseServeArgs(['serve', '--addr', '0.0.0.0:8790'], { PB_HOST_DEPLOY_KEYS: '/k.json' });
    expect(fromEnv.ok && fromEnv.options.deployKeys).toBe('/k.json');
    const refused = parseServeArgs(['serve', '--addr', '0.0.0.0:8790'], {});
    expect(!refused.ok && refused.message).toContain('--deploy-keys');
  });

  it('starts with keys, warns about the legacy token, and refuses a broken key file', async () => {
    const root = await tempDir();
    try {
      const keys = join(root, 'keys.json');
      await writeFile(keys, JSON.stringify([{ kid: signer.kid, publicKey: signer.publicKey }]));
      const out: string[] = [];
      const err: string[] = [];
      const io = { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) };
      const code = await main(['serve', '--addr', '127.0.0.1:0', '--root', join(root, 'store'), '--deploy-keys', keys], { PB_HOST_TOKEN: 'legacy' }, io);
      expect(code).toBeNull();
      expect(out.join('')).toContain('deploy keys:');
      expect(err.join('')).toContain('bypasses the per-site checks');

      await writeFile(keys, 'not json');
      const broken: string[] = [];
      expect(await main(['serve', '--addr', '127.0.0.1:0', '--root', join(root, 'store2'), '--deploy-keys', keys], {}, { stdout: () => undefined, stderr: (t) => broken.push(t) })).toBe(1);
      expect(broken.join('')).toContain('deploy keys');
      expect(await main(['serve', '--addr', '127.0.0.1:0', '--root', join(root, 'store3'), '--deploy-keys', join(root, 'missing.json')], {}, { stdout: () => undefined, stderr: () => undefined })).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
