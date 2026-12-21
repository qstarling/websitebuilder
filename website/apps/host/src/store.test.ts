import { readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostError, HostStore } from './store.js';
import { sha256, tempDir } from './test/helpers.js';

let root: string;
let clock: number;
let store: HostStore;
beforeEach(async () => {
  root = await tempDir();
  clock = Date.parse('2026-01-01T00:00:00Z');
  store = await HostStore.open(root, { keepDeploys: 2, pendingTtlMs: 60_000 }, () => clock);
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function* chunks(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part);
}
const entry = (path: string, content: string) => ({ path, sha256: sha256(content), size: Buffer.byteLength(content) });

async function deploy(site: string, files: Record<string, string>, production = false) {
  const { deploy: record, missing } = await store.createDeploy(site, Object.entries(files).map(([p, c]) => entry(p, c)), production);
  for (const hash of missing) await store.putBlob(site, record.id, hash, chunks(Object.values(files).find((c) => sha256(c) === hash)!));
  clock += 1000;
  return store.finishDeploy(site, record.id);
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HostError) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('HostStore', () => {
  it('stores each file once and reports only the missing ones', async () => {
    await deploy('blog', { 'index.html': 'home', 'a.txt': 'same', 'b.txt': 'same' });
    const { missing } = await store.createDeploy('blog', [entry('index.html', 'home'), entry('new.txt', 'new')], false);
    expect(missing).toEqual([sha256('new')]);
    const blobs = (await readdir(join(root, 'blobs'), { recursive: true })) as string[];
    expect(blobs.filter((name) => name.includes('/')).length).toBe(2);
  });

  it('refuses bad file lists as a whole', async () => {
    const bad = async (files: unknown) => refusal(store.createDeploy('blog', files, false));
    expect(await bad([])).toBe('empty-deploy');
    expect(await bad('x')).toBe('bad-request');
    expect(await bad([entry('../etc/passwd', 'x')])).toBe('bad-path');
    expect(await bad([entry('a', 'x'), entry('a', 'y')])).toBe('duplicate-path');
    expect(await bad([{ path: 'a', sha256: 'abc', size: 1 }])).toBe('bad-hash');
    expect(await bad([{ path: 'a', sha256: sha256('x'), size: -1 }])).toBe('bad-size');
    expect(await readdir(join(root, 'sites'))).toEqual([]);
    expect(await refusal(store.createDeploy('../x', [entry('a', 'x')], false))).toBe('bad-site');
  });

  it('enforces the size limits', async () => {
    const small = await HostStore.open(root, { maxFiles: 2, maxFileBytes: 10, maxDeployBytes: 15 });
    expect(await refusal(small.createDeploy('s', [entry('a', '1'), entry('b', '2'), entry('c', '3')], false))).toBe('too-many-files');
    expect(await refusal(small.createDeploy('s', [entry('a', 'x'.repeat(11))], false))).toBe('file-too-large');
    expect(await refusal(small.createDeploy('s', [entry('a', 'x'.repeat(8)), entry('b', 'y'.repeat(8))], false))).toBe('deploy-too-large');
  });

  it('only takes files the deploy lists, at their size and hash', async () => {
    const { deploy: record } = await store.createDeploy('blog', [entry('index.html', 'home')], false);
    const hash = sha256('home');
    expect(await refusal(store.putBlob('blog', record.id, sha256('other'), chunks('other')))).toBe('not-in-deploy');
    expect(await refusal(store.putBlob('blog', record.id, hash, chunks('home', '!')))).toBe('size-mismatch');
    expect(await refusal(store.putBlob('blog', record.id, hash, chunks('hom')))).toBe('size-mismatch');
    expect(await refusal(store.putBlob('blog', record.id, hash, chunks('HOME')))).toBe('hash-mismatch');
    expect(await store.hasBlob(hash)).toBe(false);
    // No temporary files are left behind.
    expect(((await readdir(join(root, 'blobs'), { recursive: true })) as string[]).filter((n) => n.includes('tmp'))).toEqual([]);
    expect(await refusal(store.putBlob('blog', 'aaaaaaaaaaaa', hash, chunks('home')))).toBe('not-found');
  });

  it('finishes a deploy only when every file is there', async () => {
    const { deploy: record } = await store.createDeploy('blog', [entry('index.html', 'home')], false);
    expect(await refusal(store.finishDeploy('blog', record.id))).toBe('missing-files');
    await store.putBlob('blog', record.id, sha256('home'), chunks('home'));
    expect((await store.finishDeploy('blog', record.id)).status).toBe('ready');
    expect(await refusal(store.putBlob('blog', record.id, sha256('home'), chunks('home')))).toBe('deploy-finished');
  });

  it('records the pages\' policies from _headers and the files the deploy links, when it is finished', async () => {
    const big = `/\n  Content-Security-Policy: ${'x'.repeat(9000)}\n`;
    const record = await deploy('blog', {
      'index.html': '<img src="https://assets.example/files/a-320w.0123456789ab.webp">',
      'about/index.html': 'about',
      _headers: `/about\n  Content-Security-Policy: script-src 'self'\n/about/index.html\n  Content-Security-Policy: a\n${big}`,
    });
    expect(record.headers).toEqual({ 'about/index.html': { csp: "script-src 'self'" } });
    expect(record.warnings).toEqual([
      '_headers line 4: about/index.html has a Content-Security-Policy already; the first is kept.',
      '_headers line 6: the Content-Security-Policy is empty, too long or not plain text, so the host\'s default is sent.',
    ]);
    expect(record.linkedFiles).toEqual(['a-320w.0123456789ab.webp']);
    const reopened = await HostStore.open(root);
    expect(await reopened.getDeploy('blog', record.id)).toEqual(record);
    expect(await reopened.linkedFiles()).toEqual(['a-320w.0123456789ab.webp']);
  });

  it('fails the linked files of a finished deploy whose file is gone, rather than leave its links out', async () => {
    const record = await deploy('blog', { 'index.html': '<img src="/files/a-320w.0123456789ab.webp">', 'about/index.html': 'about' });
    // Finished before the host recorded the links, and a file lost since.
    const path = join(root, 'sites', 'blog', 'deploys', `${record.id}.json`);
    const { linkedFiles: _linked, ...old } = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify(old));
    await rm(store.blobPath(sha256('<img src="/files/a-320w.0123456789ab.webp">')));
    const reopened = await HostStore.open(root);
    await expect(reopened.linkedFiles()).rejects.toThrow(/ENOENT/);
    // An unfinished deploy's files not uploaded yet are only skipped.
    const { deploy: pending } = await reopened.createDeploy('blog', [entry('index.html', '<img src="/files/b-320w.0123456789ab.webp">')], false);
    expect(pending.status).toBe('pending');
    await rm(path);
    expect(await reopened.linkedFiles()).toEqual([]);
  });

  it('goes live when deployed for production, and promotes and rolls back', async () => {
    const first = await deploy('blog', { 'index.html': 'v1' }, true);
    expect((await store.getSite('blog')).production).toBe(first.id);
    const preview = await deploy('blog', { 'index.html': 'v2' });
    expect((await store.getSite('blog')).production).toBe(first.id);
    await store.setProduction('blog', preview.id);
    await store.setProduction('blog', first.id);
    const site = await store.getSite('blog');
    expect(site.production).toBe(first.id);
    expect(site.history.map((h) => h.deploy)).toEqual([first.id, preview.id, first.id]);
    // The pointer survives a restart.
    const reopened = await HostStore.open(root);
    expect((await reopened.getSite('blog')).production).toBe(first.id);
  });

  it('does not make an unfinished deploy live', async () => {
    const { deploy: record } = await store.createDeploy('blog', [entry('index.html', 'x')], false);
    expect(await refusal(store.setProduction('blog', record.id))).toBe('deploy-pending');
  });

  it('keeps production and the newest deploys, and deletes files nothing uses once they are old', async () => {
    const live = await deploy('blog', { 'index.html': 'live' }, true);
    const d2 = await deploy('blog', { 'index.html': 'two' });
    const d3 = await deploy('blog', { 'index.html': 'three' });
    const d4 = await deploy('blog', { 'index.html': 'four' });
    const ids = (await store.listDeploys('blog')).map((d) => d.id);
    expect(ids).toEqual([d4.id, d3.id, live.id]);
    expect(ids).not.toContain(d2.id);
    // "two" is unused now, but too recent to delete: a deploy being uploaded might want it.
    expect(await store.hasBlob(sha256('two'))).toBe(true);
    const old = new Date(clock - 120_000);
    await utimes(store.blobPath(sha256('two')), old, old);
    await store.prune();
    expect(await store.hasBlob(sha256('two'))).toBe(false);
    expect(await store.hasBlob(sha256('live'))).toBe(true);
  });

  it('drops unfinished deploys after a while', async () => {
    const { deploy: record } = await store.createDeploy('blog', [entry('index.html', 'x')], false);
    clock += 30_000;
    await store.prune();
    expect(await store.getDeploy('blog', record.id)).not.toBeNull();
    clock += 60_000;
    await store.prune();
    expect(await store.getDeploy('blog', record.id)).toBeNull();
  });
});
