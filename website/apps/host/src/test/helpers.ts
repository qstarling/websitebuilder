import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { request as httpRequest, createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyId, parseDeployKeys } from '../deploy-tokens.js';
import { fixedKeys, type KeySource } from '../key-file.js';
import { createHost, type Host, type HostConfig } from '../server.js';
import { HostStore, type StoreLimits } from '../store.js';

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pb-host-'));
}

export interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: () => any;
}

export interface TestHost {
  store: HostStore;
  host: Host;
  server: Server;
  root: string;
  request(method: string, path: string, options?: { host?: string; headers?: Record<string, string>; body?: string | Uint8Array }): Promise<Response>;
  /** An API call from the CLI: token and deploy header included. */
  api(method: string, path: string, body?: unknown): Promise<Response>;
  /** Deploys `files` (path -> content) through the API, with `token` (the legacy one by default), and returns the finished deploy. */
  deploy(site: string, files: Record<string, string>, production?: boolean, token?: string): Promise<any>;
  close(): Promise<void>;
}

export const TOKEN = 'test-token-1234';

export async function startTestHost(config: Partial<Omit<HostConfig, 'store'>> = {}, limits: Partial<StoreLimits> = {}, now?: () => number): Promise<TestHost> {
  const root = await tempDir();
  const store = await HostStore.open(root, limits, now);
  const host = createHost({ store, sitesUrl: 'http://localhost:8790', allowedOrigins: ['http://localhost:5173'], token: TOKEN, ...config });
  const server = createServer(host.handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const request: TestHost['request'] = (method, path, options = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method, path, headers: { host: options.host ?? 'localhost:8790', ...options.headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) });
          });
        },
      );
      req.on('error', reject);
      req.end(options.body);
    });

  const api = (method: string, path: string, body?: unknown, token = TOKEN) =>
    request(method, path, {
      headers: { authorization: `Bearer ${token}`, 'x-pb-deploy': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const deploy: TestHost['deploy'] = async (site, files, production = false, token = TOKEN) => {
    const list = Object.entries(files).map(([path, content]) => ({ path, sha256: sha256(content), size: Buffer.byteLength(content) }));
    const started = await api('POST', `/v1/sites/${site}/deploys`, { files: list, production }, token);
    if (started.status !== 201) throw new Error(`start: ${started.status} ${started.text}`);
    const { deploy: record, missing } = started.json();
    for (const hash of missing as string[]) {
      const content = Object.values(files).find((value) => sha256(value) === hash)!;
      const put = await request('PUT', `/v1/sites/${site}/deploys/${record.id}/files/${hash}`, {
        headers: { authorization: `Bearer ${token}`, 'x-pb-deploy': '1' },
        body: content,
      });
      if (put.status !== 204) throw new Error(`put: ${put.status} ${put.text}`);
    }
    const finished = await api('POST', `/v1/sites/${site}/deploys/${record.id}/finish`, {}, token);
    if (finished.status !== 200) throw new Error(`finish: ${finished.status} ${finished.text}`);
    return finished.json().deploy;
  };

  return {
    store,
    host,
    server,
    root,
    request,
    api,
    deploy,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** The order of pb-api's claims, which a payload must keep. */
const CLAIMS = ['kid', 'iss', 'aud', 'sub', 'site', 'act', 'iat', 'nbf', 'exp', 'jti', 'rev', 'qb'];

/** Signs a payload as pb-api would: its claims in pb-api's order (unknown ones after them). */
export function signToken(key: KeyObject, payload: Record<string, unknown>): string {
  const keys = [...CLAIMS.filter((name) => name in payload), ...Object.keys(payload).filter((name) => !CLAIMS.includes(name))];
  const ordered = Object.fromEntries(keys.map((name) => [name, payload[name]]));
  const signed = `pbdt1.${Buffer.from(JSON.stringify(ordered)).toString('base64url')}`;
  return `${signed}.${sign(null, Buffer.from(signed), key).toString('base64url')}`;
}

/** A signing key, its kid and key list entry, and the deploy keys that check its tokens. */
export function testSigner(): { keys: KeySource; kid: string; publicKey: string; token(claims: Record<string, unknown>): string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  const kid = keyId(Buffer.from(x, 'base64url'));
  return {
    keys: fixedKeys(parseDeployKeys(JSON.stringify([{ kid, publicKey: x }]))),
    kid,
    publicKey: x,
    token: (claims) => {
      const now = Math.floor(Date.now() / 1000);
      return signToken(privateKey, { kid, iss: 'pb-api', aud: 'pb-host', sub: 'usr_alice', act: ['read', 'deploy'], iat: now, nbf: now, exp: now + 900, jti: `jti-${Math.random()}`, ...claims });
    },
  };
}

/** One GET of `path` at the host name `hostName`, answered by `host` on a server of its own. */
export async function serveOnce(host: Host, path: string, hostName: string): Promise<Response> {
  const server = createServer(host.handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path, headers: { host: hostName } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) });
        });
      }).on('error', reject).end();
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function* chunks(content: string) {
  yield Buffer.from(content);
}

/** Deploys files to a site straight into a store, finished unless `finish` is false. */
export async function deployTo(target: HostStore, site: string, files: Record<string, string>, options: { production?: boolean; finish?: boolean } = {}) {
  const list = Object.entries(files).map(([path, content]) => ({ path, sha256: sha256(content), size: Buffer.byteLength(content) }));
  const { deploy: record, missing } = await target.createDeploy(site, list, options.production ?? false);
  for (const hash of missing) await target.putBlob(site, record.id, hash, chunks(Object.values(files).find((c) => sha256(c) === hash)!));
  return options.finish === false ? record : target.finishDeploy(site, record.id);
}
