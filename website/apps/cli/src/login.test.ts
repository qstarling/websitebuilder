import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { chmod, mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { HostStore, createHost, fixedKeys, keyId, parseDeployKeys } from '@portfolio-blog/host';
import { credentialsPath, readCredentials, run } from './index.js';
import { isPlainHttpElsewhere } from './platform.js';

const TOKEN = `pbt_abcdefgh_${'A'.repeat(43)}`;
const OTHER = `pbt_bcdefghi_${'B'.repeat(43)}`;

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
const kid = keyId(Buffer.from(x, 'base64url'));
const keys = fixedKeys(parseDeployKeys(JSON.stringify([{ kid, publicKey: x }])));

function deployToken(site: string, act: string[], expired = false): string {
  const now = Math.floor(Date.now() / 1000) - (expired ? 2000 : 0);
  const payload = { kid, iss: 'pb-api', aud: 'pb-host', sub: 'usr_alice', site, act, iat: now, nbf: now, exp: now + 900, jti: `j${Math.random()}` };
  const signed = `pbdt1.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
}

/** A small stand-in for pb-api: the device login, whoami, revoking, and deploy tokens for the site "blog". */
interface FakeApi {
  url: string;
  polls: number;
  approveAfter: number;
  outcome: 'approve' | 'deny';
  revoked: string[];
  issued: { site: string; access: string }[];
  /** How many of the next deploy tokens are already expired. */
  expiredTokens: number;
  requests: { method: string; url: string; authorization?: string }[];
}

let dir: string;
let api: Server;
let host: Server;
let hostUrl: string;
let fakeApi: FakeApi;

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-cli-login-'));
  const store = await HostStore.open(join(dir, 'host'));
  host = createServer();
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const hostPort = (host.address() as AddressInfo).port;
  host.on('request', createHost({ store, sitesUrl: `http://localhost:${hostPort}`, allowedOrigins: [], deployKeys: keys }).handle);
  hostUrl = `http://127.0.0.1:${hostPort}`;

  fakeApi = { url: '', polls: 0, approveAfter: 3, outcome: 'approve', revoked: [], issued: [], expiredTokens: 0, requests: [] };
  api = createServer((req, res) => {
    void (async () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const auth = req.headers.authorization;
      fakeApi.requests.push({ method: req.method ?? '', url: req.url ?? '', ...(auth !== undefined ? { authorization: auth } : {}) });
      const known = auth === `Bearer ${TOKEN}` && !fakeApi.revoked.includes(TOKEN);
      const input = await body(req);
      switch (`${req.method} ${req.url}`) {
        case 'POST /api/v1/cli/login':
          return json(200, { deviceCode: 'device-secret', userCode: 'BCDF-GHJK', verificationUrl: `${fakeApi.url}/?cli-login=BCDF-GHJK`, interval: 5, expiresIn: 600 });
        case 'POST /api/v1/cli/login/poll':
          if (input.deviceCode !== 'device-secret') return json(410, { error: { code: 'expired-token' } });
          fakeApi.polls += 1;
          if (fakeApi.polls === 1) return json(429, { error: { code: 'slow-down' } });
          if (fakeApi.polls < fakeApi.approveAfter) return json(428, { error: { code: 'authorization-pending' } });
          if (fakeApi.outcome === 'deny') return json(403, { error: { code: 'access-denied' } });
          return json(200, { token: TOKEN, user: { username: 'alice' } });
        case 'GET /api/v1/session':
          if (!known) return json(401, { error: { code: 'invalid-token', message: 'no' } });
          return json(200, { user: { username: 'alice', displayName: 'Alice' }, token: { id: 'abcdefgh', name: 'pb on x', scopes: ['deploy', 'promote'], sites: ['blog'], allSites: false, expiresAt: '2027-03-01T00:00:00Z' } });
        case 'DELETE /api/v1/account/tokens/current':
          if (!known) return json(401, { error: { code: 'invalid-token' } });
          fakeApi.revoked.push(TOKEN);
          res.writeHead(204);
          return res.end();
      }
      const match = /^\/api\/v1\/sites\/([^/]+)\/deploy-tokens$/.exec(req.url ?? '');
      if (req.method === 'POST' && match) {
        if (!known) return json(401, { error: { code: 'invalid-token' } });
        if (match[1] !== 'blog') return json(404, { error: { code: 'not-found', message: 'There is nothing at this address.' } });
        const access = String(input.access);
        fakeApi.issued.push({ site: match[1], access });
        const act = { read: ['read'], deploy: ['read', 'deploy'], production: ['read', 'deploy', 'promote'] }[access]!;
        const expired = fakeApi.expiredTokens > 0;
        if (expired) fakeApi.expiredTokens -= 1;
        return json(201, { token: deployToken('blog', act, expired), expiresAt: '2027-01-01T00:00:00Z', hostUrl });
      }
      json(404, { error: { code: 'not-found', message: 'nothing here' } });
    })();
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  fakeApi.url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const server of [api, host]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) }, out: () => out.join(''), err: () => err.join('') };
}

const env = () => ({ XDG_CONFIG_HOME: join(dir, 'config') });
const deps = { sleep: async () => undefined };

async function writeDoc(title: string): Promise<string> {
  const doc = createEmptyDocument();
  const [first] = Object.values(doc.pages);
  doc.pages = { home: { ...first!, id: 'home', route: '/', title } };
  const path = join(dir, `${title}.json`);
  await writeFile(path, JSON.stringify(doc));
  return path;
}

describe('pb login', () => {
  it('signs in with the device flow, keeps the token readable only by you, and signs out', async () => {
    const c = capture();
    expect(await run(['login', '--api', `${fakeApi.url}/`], c.io, env(), deps)).toBe(0);
    expect(c.err()).toContain(`${fakeApi.url}/?cli-login=BCDF-GHJK`);
    expect(c.err()).toContain('BCDF-GHJK');
    expect(c.out()).toContain('as alice');
    // Slowed down once, pending once, then approved.
    expect(fakeApi.polls).toBe(3);
    const path = credentialsPath(env())!;
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ apiUrl: fakeApi.url, token: TOKEN, username: 'alice' });
    // The token never went into a URL.
    expect(fakeApi.requests.some((r) => r.url.includes('pbt_'))).toBe(false);

    const who = capture();
    expect(await run(['whoami'], who.io, env(), deps)).toBe(0);
    expect(who.out()).toContain('alice (Alice)');
    expect(who.out()).toContain('deploy, promote on blog');

    const out = capture();
    expect(await run(['logout'], out.io, env(), deps)).toBe(0);
    expect(fakeApi.revoked).toEqual([TOKEN]);
    await expect(stat(path)).rejects.toThrow();
    const again = capture();
    expect(await run(['whoami'], again.io, env(), deps)).toBe(1);
    expect(again.err()).toContain('Not signed in');
    expect(await run(['logout'], capture().io, env(), deps)).toBe(0);
  });

  it('asks the approval to pre-check each --scope, and refuses a scope it does not know', async () => {
    const c = capture();
    expect(await run(['login', '--api', fakeApi.url, '--scope', 'projects:read', '--scope', 'projects:write', '--scope', 'projects:read'], c.io, env(), deps)).toBe(0);
    expect(c.err()).toContain(`${fakeApi.url}/?cli-login=BCDF-GHJK&scope=projects%3Aread&scope=projects%3Awrite\n`);
    const unknown = capture();
    expect(await run(['login', '--api', fakeApi.url, '--scope', 'admin'], unknown.io, env(), deps)).toBe(2);
    expect(unknown.err()).toContain('"admin" is not a scope: choose from deploy, promote, projects:read, projects:write.');
    const withToken = capture();
    expect(await run(['login', '--with-token', '--api', fakeApi.url, '--scope', 'deploy'], withToken.io, env(), deps)).toBe(2);
    expect(withToken.err()).toContain('--scope does not go with --with-token');
    expect(fakeApi.polls).toBe(3);
  });

  it('stops when the login is denied', async () => {
    fakeApi.outcome = 'deny';
    const c = capture();
    expect(await run(['login', '--api', fakeApi.url], c.io, env(), deps)).toBe(1);
    expect(c.err()).toContain('denied');
    await expect(stat(credentialsPath(env())!)).rejects.toThrow();
  });

  it('reads a token from standard input, and checks it first', async () => {
    const c = capture();
    expect(await run(['login', '--with-token', '--api', fakeApi.url], c.io, env(), { readStdin: async () => `${TOKEN}\n` })).toBe(0);
    expect((await readCredentials(env()))?.token).toBe(TOKEN);
    const bad = capture();
    expect(await run(['login', '--with-token', '--api', fakeApi.url], bad.io, env(), { readStdin: async () => 'nope' })).toBe(1);
    expect(bad.err()).toContain('not an API token');
    const unknown = capture();
    expect(await run(['login', '--with-token', '--api', fakeApi.url], unknown.io, env(), { readStdin: async () => OTHER })).toBe(1);
    expect(unknown.err()).toContain('not valid any more');
  });

  it('never takes a token as an argument', async () => {
    const c = capture();
    expect(await run(['login', '--token', TOKEN], c.io, env(), deps)).toBe(2);
    expect(c.err()).not.toContain(TOKEN);
    expect(await run(['deploy', 'x.json', '--site', 'blog', '--token', TOKEN], capture().io, env(), deps)).toBe(2);
    expect(await run(['login', 'pbt_x'], capture().io, env(), deps)).toBe(2);
    const noApi = capture();
    expect(await run(['login'], noApi.io, env(), deps)).toBe(1);
    expect(noApi.err()).toContain('--api');
  });

  it('refuses a credentials file others can read, and a broken one', async () => {
    const path = credentialsPath(env())!;
    await mkdir(join(dir, 'config', 'pb'), { recursive: true });
    await writeFile(path, JSON.stringify({ apiUrl: fakeApi.url, token: TOKEN }), { mode: 0o644 });
    await chmod(path, 0o644);
    const c = capture();
    expect(await run(['deploys', '--site', 'blog'], c.io, env(), deps)).toBe(1);
    expect(c.err()).toContain('chmod 600');
    expect(await run(['whoami'], capture().io, env(), deps)).toBe(1);
    await chmod(path, 0o600);
    await writeFile(path, 'not json');
    const broken = capture();
    expect(await run(['whoami'], broken.io, env(), deps)).toBe(1);
    expect(broken.err()).toContain('not valid JSON');
    await writeFile(path, JSON.stringify({ apiUrl: fakeApi.url, token: 'x' }));
    expect(await run(['whoami'], capture().io, env(), deps)).toBe(1);
  });

  it('takes $PB_API_TOKEN and $PB_API_URL instead of the file', async () => {
    const c = capture();
    expect(await run(['whoami'], c.io, { ...env(), PB_API_TOKEN: TOKEN, PB_API_URL: fakeApi.url }, deps)).toBe(0);
    expect(c.out()).toContain('from $PB_API_TOKEN');
    const noUrl = capture();
    expect(await run(['whoami'], noUrl.io, { ...env(), PB_API_TOKEN: TOKEN }, deps)).toBe(1);
    expect(noUrl.err()).toContain('PB_API_URL');
    expect(await run(['whoami'], capture().io, { ...env(), PB_API_TOKEN: 'nope', PB_API_URL: fakeApi.url }, deps)).toBe(1);
  });
});

describe('pb deploy with an account', () => {
  const signedIn = () => ({ ...env(), PB_API_TOKEN: TOKEN, PB_API_URL: fakeApi.url });

  it('gets a deploy token per command, with the access it needs, and deploys to the host pb-api names', async () => {
    const first = capture();
    expect(await run(['deploy', await writeDoc('One'), '--site', 'blog'], first.io, signedIn(), deps)).toBe(0);
    const id = /as ([a-z2-7]{12})/.exec(first.out())![1]!;
    const list = capture();
    expect(await run(['deploys', '--site', 'blog'], list.io, signedIn(), deps)).toBe(0);
    expect(list.out()).toContain(id);
    expect(await run(['promote', id, '--site', 'blog'], capture().io, signedIn(), deps)).toBe(0);
    expect(await run(['deploy', await writeDoc('Two'), '--site', 'blog', '--prod'], capture().io, signedIn(), deps)).toBe(0);
    expect(fakeApi.issued.map((i) => i.access)).toEqual(['deploy', 'read', 'production', 'production']);
    // A site the account cannot deploy to: pb-api's answer, and nothing deployed.
    const other = capture();
    expect(await run(['deploy', await writeDoc('Three'), '--site', 'other'], other.io, signedIn(), deps)).toBe(1);
    expect(other.err()).toContain('nothing at this address');
  });

  it('replaces a deploy token that expires mid-deploy', async () => {
    fakeApi.expiredTokens = 1;
    const c = capture();
    expect(await run(['deploy', await writeDoc('Late'), '--site', 'blog'], c.io, signedIn(), deps)).toBe(0);
    expect(fakeApi.issued).toHaveLength(2);
  });

  it('prefers the account to $PB_HOST_TOKEN, and --host to the host pb-api names', async () => {
    const c = capture();
    expect(await run(['deploys', '--site', 'blog', '--host', 'http://127.0.0.1:1'], c.io, { ...signedIn(), PB_HOST_TOKEN: 'legacy' }, deps)).toBe(1);
    expect(c.err()).toContain('Could not reach the host at http://127.0.0.1:1');
    expect(fakeApi.issued).toHaveLength(1);
  });

  it('logs in with --with-token and then deploys, against the same stack', async () => {
    expect(await run(['login', '--with-token', '--api', fakeApi.url], capture().io, env(), { readStdin: async () => TOKEN })).toBe(0);
    const c = capture();
    expect(await run(['deploy', await writeDoc('Saved'), '--site', 'blog'], c.io, env(), deps)).toBe(0);
    expect(c.out()).toContain('Preview: http://');
  });
});

describe('tokens only over https, but to this machine', () => {
  it('tells this machine from others', () => {
    for (const url of ['http://localhost:8791', 'http://pb.localhost', 'http://127.0.0.1:1', 'http://127.9.8.7', 'http://[::1]:8791', 'https://example.com']) {
      expect(isPlainHttpElsewhere(url), url).toBe(false);
    }
    for (const url of ['http://example.com', 'HTTP://Example.com:80', 'http://128.0.0.1', 'http://localhost.example.com', 'http://[::2]']) {
      expect(isPlainHttpElsewhere(url), url).toBe(true);
    }
  });

  it('refuses an account server over plain http elsewhere, however it is given', async () => {
    const login = capture();
    expect(await run(['login', '--api', 'http://example.com'], login.io, env(), deps)).toBe(1);
    expect(login.err()).toContain('The account server at http://example.com must be https://');
    expect(await run(['whoami'], capture().io, { ...env(), PB_API_TOKEN: TOKEN, PB_API_URL: 'http://example.com' }, deps)).toBe(1);
    await mkdir(join(dir, 'config', 'pb'), { recursive: true });
    const path = credentialsPath(env())!;
    await writeFile(path, JSON.stringify({ apiUrl: 'http://example.com', token: TOKEN, username: 'alice' }), { mode: 0o600 });
    const saved = capture();
    expect(await run(['whoami'], saved.io, env(), deps)).toBe(1);
    expect(saved.err()).toContain('must be https://');
  });

  it('asks for no deploy token for a host over plain http elsewhere', async () => {
    const c = capture();
    const signedIn = { ...env(), PB_API_TOKEN: TOKEN, PB_API_URL: fakeApi.url };
    expect(await run(['deploys', '--site', 'blog', '--host', 'http://example.com'], c.io, signedIn, deps)).toBe(1);
    expect(c.err()).toContain('The host at http://example.com must be https://');
    expect(fakeApi.issued).toHaveLength(0);
  });

  it('warns when $PB_HOST_TOKEN goes over plain http elsewhere', async () => {
    const c = capture();
    await run(['deploys', '--site', 'blog', '--host', 'http://example.invalid:1'], c.io, { ...env(), PB_HOST_TOKEN: 'legacy' }, deps);
    expect(c.err()).toContain('warning: sending PB_HOST_TOKEN over plain http to example.invalid:1');
    const local = capture();
    await run(['deploys', '--site', 'blog', '--host', hostUrl], local.io, { ...env(), PB_HOST_TOKEN: 'legacy' }, deps);
    expect(local.err()).not.toContain('warning');
  });
});
