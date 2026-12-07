import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsError, credentialsPath, readCredentials, run, writeCredentials } from './index.js';
import { createPlatform, normalizeApiUrl, type PlatformFetch } from './platform.js';

const TOKEN = `pbt_abcdefgh_${'A'.repeat(43)}`;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-cli-credentials-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) }, out: () => out.join(''), err: () => err.join('') };
}

/** A pb-api that answers every request with `status` and `body`. */
const answering = (status: number, body: unknown): PlatformFetch => async () =>
  new Response(body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body), { status });

describe('credentials', () => {
  it('lives under $XDG_CONFIG_HOME, else ~/.config, else nowhere', async () => {
    expect(credentialsPath({ XDG_CONFIG_HOME: '/x' })).toBe('/x/pb/credentials.json');
    expect(credentialsPath({ HOME: '/home/a' })).toBe('/home/a/.config/pb/credentials.json');
    expect(credentialsPath({})).toBeNull();
    expect(await readCredentials({})).toBeNull();
    await expect(writeCredentials({}, { apiUrl: 'http://a', token: TOKEN, username: 'a' })).rejects.toThrow(CredentialsError);
    expect(await run(['logout'], capture().io, {})).toBe(0);
  });

  it('is written readable only by its owner, and refuses what is not a plain file', async () => {
    const env = { HOME: dir };
    const path = await writeCredentials(env, { apiUrl: 'http://a', token: TOKEN, username: 'a' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, '.config', 'pb'))).mode & 0o777).toBe(0o700);
    expect(await readCredentials(env)).toEqual({ apiUrl: 'http://a', token: TOKEN, username: 'a', source: 'file' });
    await rm(path);
    await mkdir(path);
    await expect(readCredentials(env)).rejects.toThrow('not a plain file');
    // A file that cannot be written leaves nothing behind.
    await expect(writeCredentials(env, { apiUrl: 'http://a', token: TOKEN, username: 'a' })).rejects.toThrow();
  });

  it('reads pb-api addresses as people write them', () => {
    expect(normalizeApiUrl('https://b.example.com/')).toBe('https://b.example.com');
    expect(normalizeApiUrl('https://b.example.com/api/v1')).toBe('https://b.example.com');
    expect(normalizeApiUrl('b.example.com')).toBeNull();
    // A long run of slashes that does not reach the end must stay linear (CodeQL: polynomial regex).
    const start = process.cpuUsage();
    expect(normalizeApiUrl(`https://b.example.com${'/'.repeat(100_000)}x`)).toBeNull();
    const used = process.cpuUsage(start);
    expect((used.user + used.system) / 1000).toBeLessThan(500);
  });
});

describe('pb login, against odd answers', () => {
  const env = () => ({ XDG_CONFIG_HOME: join(dir, 'config') });

  it('uses the saved address when --api is left out, and refuses a bad one', async () => {
    await writeCredentials(env(), { apiUrl: 'https://saved.example', token: TOKEN, username: 'a' });
    const urls: string[] = [];
    const fetcher: PlatformFetch = async (url) => {
      urls.push(url);
      return new Response(JSON.stringify({ deviceCode: 'd', userCode: 'BCDF-GHJK', verificationUrl: 'v', interval: 1, expiresIn: 1 }), { status: url.endsWith('/poll') ? 410 : 200 });
    };
    const c = capture();
    expect(await run(['login'], c.io, env(), { fetch: fetcher, sleep: async () => undefined })).toBe(1);
    expect(urls[0]).toBe('https://saved.example/api/v1/cli/login');
    expect(c.err()).toContain('expired');
    const bad = capture();
    expect(await run(['login', '--api', 'ftp://x'], bad.io, env())).toBe(1);
    expect(bad.err()).toContain('not the http(s) address');
  });

  it('waits the interval between polls', async () => {
    const whoami = { user: { username: 'alice', displayName: 'A' }, token: { id: 'x', name: 'n', scopes: ['deploy'], sites: [], allSites: true, expiresAt: 'soon' } };
    const fetcher: PlatformFetch = async (url) => {
      if (url.endsWith('/cli/login')) return new Response(JSON.stringify({ deviceCode: 'd', userCode: 'BCDF-GHJK', verificationUrl: 'v', interval: 1, expiresIn: 60 }));
      if (url.endsWith('/poll')) return new Response(JSON.stringify({ token: TOKEN, user: { username: 'alice' } }));
      return new Response(JSON.stringify(whoami));
    };
    const started = Date.now();
    expect(await run(['login', '--api', 'https://a.example'], capture().io, env(), { fetch: fetcher })).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('reads the token from standard input', async () => {
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(`${TOKEN}\n`)]), configurable: true });
    try {
      const whoami = { user: { username: 'alice', displayName: 'A' }, token: { id: 'x', name: 'n', scopes: ['deploy'], sites: [], allSites: true, expiresAt: 'soon' } };
      expect(await run(['login', '--with-token', '--api', 'https://a.example'], capture().io, env(), { fetch: answering(200, whoami) })).toBe(0);
    } finally {
      Object.defineProperty(process, 'stdin', stdin);
    }
    const who = capture();
    const whoami = { user: { username: 'alice', displayName: 'A' }, token: { id: 'x', name: 'n', scopes: ['deploy'], sites: [], allSites: false, expiresAt: 'soon' } };
    expect(await run(['whoami'], who.io, env(), { fetch: answering(200, whoami) })).toBe(0);
    expect(who.out()).toContain('on no sites');
    const all = capture();
    expect(await run(['whoami'], all.io, env(), { fetch: answering(200, { ...whoami, token: { ...whoami.token, allSites: true } }) })).toBe(0);
    expect(all.out()).toContain('all your sites');
  });

  it('still forgets the token when revoking fails, and says so', async () => {
    await writeCredentials(env(), { apiUrl: 'https://a.example', token: TOKEN, username: 'a' });
    const c = capture();
    expect(await run(['logout'], c.io, env(), { fetch: answering(500, 'oops') })).toBe(0);
    expect(c.err()).toContain('could not be revoked');
    expect(await readCredentials(env())).toBeNull();
    await writeCredentials(env(), { apiUrl: 'https://a.example', token: TOKEN, username: 'a' });
    const gone = capture();
    expect(await run(['logout'], gone.io, env(), { fetch: answering(401, { error: { code: 'invalid-token' } }) })).toBe(0);
    expect(gone.err()).toBe('');
  });
});

describe('the pb-api client', () => {
  it('turns odd answers into messages', async () => {
    const unreachable = createPlatform('http://127.0.0.1:1');
    await expect(unreachable.whoami(TOKEN)).rejects.toThrow('Could not reach the account server');
    await expect(createPlatform('https://a', answering(500, 'not json')).whoami(TOKEN)).rejects.toThrow('answered 500');
    await expect(createPlatform('https://a', answering(503, { error: { code: 'not-configured' } })).deployToken(TOKEN, 'blog', 'deploy'))
      .rejects.toThrow('signing key');
    await expect(createPlatform('https://a', answering(201, { token: 1 })).deployToken(TOKEN, 'blog', 'deploy')).rejects.toThrow('not a deploy token');
    await expect(createPlatform('https://a', answering(200, { token: 5 })).poll('d')).rejects.toThrow('not a token');
    await expect(createPlatform('https://a', answering(500, { error: { code: 'internal', message: 'Broken.' } })).poll('d')).rejects.toThrow('Broken.');
    expect(await createPlatform('https://a', answering(400, { error: { code: 'authorization-pending' } })).poll('d')).toEqual({ kind: 'pending' });
    expect(await createPlatform('https://a', answering(200, { token: 'pbt_x' })).poll('d')).toEqual({ kind: 'approved', token: 'pbt_x', username: '' });
  });
});
