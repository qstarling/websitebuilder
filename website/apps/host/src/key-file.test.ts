import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchKeyFile, type KeyFile } from './key-file.js';
import { startTestHost, tempDir, testSigner, type TestHost } from './test/helpers.js';

const k1 = testSigner();
const k2 = testSigner();
const list = (...signers: (typeof k1)[]) => JSON.stringify(signers.map(({ kid, publicKey }) => ({ kid, publicKey })));

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function keyFile(text: string, onError?: (error: Error) => void): Promise<{ path: string; file: KeyFile }> {
  const root = await tempDir();
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'keys.json');
  await writeFile(path, text);
  const file = await watchKeyFile(path, { intervalMs: 10, ...(onError !== undefined ? { onError } : {}) });
  cleanup.push(() => file.close());
  return { path, file };
}

async function host(file: KeyFile): Promise<TestHost> {
  const t = await startTestHost({ token: undefined, deployKeys: file, metricsToken: 'm' });
  cleanup.push(() => t.close());
  return t;
}

const getSite = (t: TestHost, token: string) => t.request('GET', '/v1/sites/blog', { headers: { authorization: `Bearer ${token}` } });
const metrics = async (t: TestHost) => (await t.request('GET', '/metrics', { headers: { authorization: 'Bearer m' } })).text;

describe('the deploy key file', () => {
  it('is read again when it changes, under a running host', async () => {
    const { path, file } = await keyFile(list(k1));
    const t = await host(file);
    const token = k2.token({ site: 'blog' });
    const before = await getSite(t, token);
    expect(before.status).toBe(401);
    expect(before.json().error.code).toBe('token-expired');
    expect(await metrics(t)).toContain('pb_host_deploy_keys 1');

    await writeFile(path, `{"items":${list(k1, k2)}}`);
    await vi.waitFor(async () => expect((await getSite(t, token)).status).toBe(200));
    expect(await metrics(t)).toContain('pb_host_deploy_keys 2');
    // Counted under its own reason, though answered as expired (once, or more while the file was read again).
    expect(await metrics(t)).toMatch(/pb_host_auth_failures_total\{reason="unknown-key"\} [1-9]/);
  });

  it('keeps the last keys when the file breaks, and counts the failures', async () => {
    const errors: Error[] = [];
    const { path, file } = await keyFile(list(k1, k2), (error) => errors.push(error));
    const t = await host(file);
    await writeFile(path, 'not json at all');
    await vi.waitFor(() => expect(file.reloadFailures()).toBeGreaterThan(0));
    expect(errors[0]!.message).toContain('not JSON');
    expect(file.current().size).toBe(2);
    expect((await getSite(t, k2.token({ site: 'blog' }))).status).toBe(200);
    expect(await metrics(t)).toMatch(/pb_host_deploy_keys_reload_failures_total [1-9]/);

    // Mended, it is read again.
    await writeFile(path, list(k1));
    await vi.waitFor(() => expect(file.current().size).toBe(1));
  });

  it('must be readable at the start', async () => {
    await expect(watchKeyFile('/nonexistent/keys.json')).rejects.toThrow('Cannot use the deploy keys');
    await expect(keyFile('[]')).rejects.toThrow('non-empty');
  });
});
