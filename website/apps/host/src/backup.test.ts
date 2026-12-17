import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupStore } from './backup.js';
import { checkStore } from './check.js';
import { HostStore } from './store.js';
import { deployTo, sha256, tempDir } from './test/helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('pb-host backup', () => {
  it('takes sound backups while deploys, promotions and pruning go on', async () => {
    // One deploy kept besides production, and unused files deleted at once: every deploy prunes the one before.
    const store = await HostStore.open(join(dir, 'store'), { keepDeploys: 1, pendingTtlMs: 0 });
    const first = await deployTo(store, 'blog', { 'index.html': 'v0', 'logo.svg': 'logo' }, { production: true });
    let done = false;
    const deploys = (async () => {
      for (let i = 1; i <= 30; i += 1) {
        const next = await deployTo(store, i % 2 ? 'blog' : 'docs', { 'index.html': `v${i}`, 'logo.svg': 'logo' }, { production: i % 3 === 0 });
        if (i % 5 === 0) await store.setProduction(next.site, next.id);
      }
      done = true;
    })();
    const backups: string[] = [];
    while (!done) {
      const out = join(dir, `backup-${backups.length}`);
      await backupStore(join(dir, 'store'), out, () => undefined);
      backups.push(out);
    }
    await deploys;
    expect(backups.length).toBeGreaterThan(0);
    for (const out of backups) {
      expect(await checkStore(out, { verify: true })).toMatchObject({ problems: [], warnings: [], notes: [] });
    }
    const last = join(dir, 'last');
    const result = await backupStore(join(dir, 'store'), last, () => undefined);
    expect(await checkStore(last, { verify: true })).toMatchObject({ problems: [], warnings: [], notes: [] });
    expect(result).toEqual({ sites: 2, deploys: 4, blobs: 5 });
    expect(first.id).toMatch(/^[a-z2-7]{12}$/);
  });

  it('leaves out unfinished deploys, and refuses a store with a missing file', async () => {
    const store = await HostStore.open(join(dir, 'store'));
    const live = await deployTo(store, 'blog', { 'index.html': 'home' }, { production: true });
    const pending = await deployTo(store, 'blog', { 'index.html': 'next' }, { finish: false });
    const warnings: string[] = [];
    expect(await backupStore(join(dir, 'store'), join(dir, 'a'), (line) => warnings.push(line))).toEqual({ sites: 1, deploys: 1, blobs: 1 });
    expect(warnings).toEqual([`left out deploy blog/${pending.id}: it is not finished`]);
    expect(JSON.parse(await readFile(join(dir, 'a', 'sites', 'blog', 'site.json'), 'utf8')).production).toBe(live.id);

    await expect(backupStore(join(dir, 'store'), join(dir, 'a'), () => undefined)).rejects.toThrow('EEXIST');
    await rm(store.blobPath(sha256('home')));
    await expect(backupStore(join(dir, 'store'), join(dir, 'b'), () => undefined)).rejects.toThrow(`deploy blog/${live.id} is finished, but its file`);
    await writeFile(join(dir, 'store', 'sites', 'blog', 'deploys', `${live.id}.json`), '{');
    await expect(backupStore(join(dir, 'store'), join(dir, 'c'), () => undefined)).rejects.toThrow('the record does not parse');
    await expect(backupStore(join(dir, 'none'), join(dir, 'd'), () => undefined)).rejects.toThrow('There is no pb-host store');
  });

  it('backs up an empty store to a store that checks', async () => {
    await HostStore.open(join(dir, 'store'));
    expect(await backupStore(join(dir, 'store'), `${join(dir, 'out')}/`, () => undefined)).toEqual({ sites: 0, deploys: 0, blobs: 0 });
    expect(await checkStore(join(dir, 'out'))).toMatchObject({ sites: 0, problems: [] });
  });

  it('fails rather than leave out a production deploy or a deploys folder it cannot read', async () => {
    const store = await HostStore.open(join(dir, 'store'));
    const live = await deployTo(store, 'blog', { 'index.html': 'home' }, { production: true });
    await rm(join(dir, 'store', 'sites', 'blog', 'deploys', `${live.id}.json`));
    await expect(backupStore(join(dir, 'store'), join(dir, 'a'), () => undefined)).rejects.toThrow(
      `site blog: its production deploy ${live.id} could not be copied`,
    );
    // A backup that did not finish leaves its folder empty, which check refuses, and the copy beside it.
    await expect(checkStore(join(dir, 'a'))).rejects.toThrow('There is no pb-host store');
    await expect(checkStore(join(dir, 'a.partial'))).resolves.toMatchObject({ sites: 1 });

    // A site with no deploys folder is fine; one that cannot be read is not.
    await mkdir(join(dir, 'store', 'sites', 'empty'));
    await rm(join(dir, 'store', 'sites', 'blog'), { recursive: true });
    expect(await backupStore(join(dir, 'store'), join(dir, 'b'), () => undefined)).toEqual({ sites: 1, deploys: 0, blobs: 0 });
    await mkdir(join(dir, 'store', 'sites', 'blog'));
    await writeFile(join(dir, 'store', 'sites', 'blog', 'deploys'), '');
    await expect(backupStore(join(dir, 'store'), join(dir, 'c'), () => undefined)).rejects.toThrow('ENOTDIR');
  });
});
