import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRoot, createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { HostStore, createHost, fixedKeys, keyId, parseDeployKeys } from '@portfolio-blog/host';
import type { AccountHosting, DeployAccess } from './account-hosting';
import { createAssetState } from './asset-state';
import { accountTarget, deployDocument, promoteDeploy } from './hosting.js';
import type { StorageLike } from './projects';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
const kid = keyId(Buffer.from(x, 'base64url'));
const keys = fixedKeys(parseDeployKeys(JSON.stringify([{ kid, publicKey: x }])));
const ACTS: Record<DeployAccess, string[]> = { read: ['read'], deploy: ['read', 'deploy'], production: ['read', 'deploy', 'promote'] };

function deployToken(site: string, access: DeployAccess, expired = false): string {
  const now = Math.floor(Date.now() / 1000) - (expired ? 3000 : 0);
  const payload = { kid, iss: 'pb-api', aud: 'pb-host', sub: 'usr_a', site, act: ACTS[access], iat: now, nbf: now, exp: now + 900, jti: `j${Math.random()}` };
  const signed = `pbdt1.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
}

let dir: string;
let server: Server;
let port: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-editor-account-host-'));
  const store = await HostStore.open(dir);
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  server.on('request', createHost({ store, sitesUrl: `http://localhost:${port}`, allowedOrigins: [], deployKeys: keys }).handle);
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/** An account whose deploy tokens are signed here; the first `expired` of them are already expired. */
function fakeAccount(expired = 0) {
  const issued: { site: string; access: DeployAccess }[] = [];
  const account: AccountHosting = {
    sites: async () => [{ name: 'blog', role: 'owner' }],
    createSite: async (name) => ({ name, role: 'owner' }),
    deployToken: async (site, access) => {
      issued.push({ site, access });
      return { token: deployToken(site, access, issued.length <= expired), hostUrl: `http://127.0.0.1:${port}` };
    },
    uploadToken: async () => ({ token: 'pbdt1.upload', assetsUrl: 'http://assets.example', expiresAt: new Date(Date.now() + 900_000).toISOString() }),
    openDomains: () => undefined,
  };
  return { account, issued };
}

function visit(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', headers: { host } }, (res) => {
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

const noSettings = { url: '', token: '' };

describe('deploying through the account', () => {
  it('deploys a preview and makes it live with deploy tokens, to the host the account names', async () => {
    const { account, issued } = fakeAccount();
    const outcome = await deployDocument(doc('Mine'), { settings: noSettings, site: 'blog', siteUrl: '', bundleImages: false, production: false, account });
    if (!outcome.ok) throw new Error(outcome.message);
    expect(await visit(new URL(outcome.deploy.previewUrl).host)).toContain('<title>Mine</title>');
    const promoted = await promoteDeploy(noSettings, 'blog', outcome.deploy.id, undefined, account);
    expect(promoted.ok).toBe(true);
    expect(issued.map((i) => i.access)).toEqual(['deploy', 'production']);
    const live = await deployDocument(doc('Live'), { settings: noSettings, site: 'blog', siteUrl: '', bundleImages: false, production: true, account });
    expect(live.ok && live.deploy.production).toBe(true);
  });

  it('replaces a token that expired, once', async () => {
    const { account, issued } = fakeAccount(1);
    const outcome = await deployDocument(doc('Late'), { settings: noSettings, site: 'blog', siteUrl: '', bundleImages: false, production: false, account });
    expect(outcome.ok).toBe(true);
    expect(issued).toHaveLength(2);
    // A source only renews the token it was told expired.
    const target = await accountTarget(account, 'blog', 'read');
    const source = target.token as (expired?: string) => Promise<string>;
    const first = await source();
    expect(await source('another token')).toBe(first);
    expect(await source(first)).not.toBe(first);
  });

  it('reports an account that gives no token', async () => {
    const account: AccountHosting = { ...fakeAccount().account, deployToken: async () => { throw new Error('You cannot deploy to this site.'); } };
    const outcome = await deployDocument(doc('No'), { settings: noSettings, site: 'blog', siteUrl: '', bundleImages: false, production: false, account });
    expect(outcome).toEqual({ ok: false, message: 'The deploy failed: You cannot deploy to this site.' });
    expect((await promoteDeploy(noSettings, 'blog', 'abcdefghijkl', undefined, account)).ok).toBe(false);
    // Without an account the host's address is still needed.
    expect((await promoteDeploy(noSettings, 'blog', 'abcdefghijkl')).ok).toBe(false);
  });
});

describe('uploads through the account', () => {
  const storage: StorageLike = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };

  it('use an upload token kept in memory until it nearly expires, and the settings when signed out', async () => {
    let issued = 0;
    let expiresIn = 900_000;
    const account: AccountHosting = {
      ...fakeAccount().account,
      uploadToken: async () => ({ token: `pbdt1.upload-${++issued}`, assetsUrl: 'http://assets.example', expiresAt: new Date(Date.now() + expiresIn).toISOString() }),
    };
    await createRoot(async (dispose) => {
      const [signedIn, setSignedIn] = createSignal<AccountHosting | null>(account);
      const state = createAssetState({
        storage, document: () => createEmptyDocument(), selectedNode: () => null, tryCommit: () => [], setStatus: () => undefined, account: signedIn,
      });
      expect(state.viaAccount()).toBe(true);
      expect(await state.uploadTarget()).toEqual({ url: 'http://assets.example', token: 'pbdt1.upload-1' });
      expect((await state.uploadTarget()).token).toBe('pbdt1.upload-1');
      expect(issued).toBe(1);
      // A token expiring within the minute is renewed.
      setSignedIn({ ...account });
      expiresIn = 30_000;
      expect((await state.uploadTarget()).token).toBe('pbdt1.upload-2');
      expiresIn = 900_000;
      expect((await state.uploadTarget()).token).toBe('pbdt1.upload-3');
      expect((await state.uploadTarget()).token).toBe('pbdt1.upload-3');
      setSignedIn(null);
      expect(state.viaAccount()).toBe(false);
      expect((await state.uploadTarget()).url).toBe('http://127.0.0.1:8787');
      expect(storage.getItem('portfolio-builder-asset-server')).toBeNull();
      dispose();
    });
  });

  it('says when no upload token comes', async () => {
    const account: AccountHosting = { ...fakeAccount().account, uploadToken: async () => { throw new Error('Sign in again.'); } };
    const statuses: string[] = [];
    await createRoot(async (dispose) => {
      const image = { id: 'pic', type: 'image', parentId: 'home', properties: {} } as never;
      const state = createAssetState({
        storage, document: () => createEmptyDocument(), selectedNode: () => image, tryCommit: () => [], setStatus: (s) => statuses.push(s), account: () => account,
      });
      await state.uploadToSelected(new File([new Uint8Array([1])], 'x.png'));
      expect(state.uploadError()).toContain('No upload token from your account: Sign in again.');
      dispose();
    });
  });
});
