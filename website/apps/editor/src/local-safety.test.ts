import { createEmptyDocument, serializeDocument, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import { createLocalSafety, getSafety } from './local-safety';
import { memoryVault, type Vault } from './local-vault';
import { POLICY } from './local-versions';
import { ProjectStore, memoryStorage } from './projects';

const MINUTE = 60_000;
const DAY = 86_400_000;

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}

const json = (title: string) => serializeDocument(site(title))!;

function setup(vault: Vault = memoryVault()) {
  const store = new ProjectStore(memoryStorage());
  const clock = { now: 100 * DAY };
  const safety = createLocalSafety(vault, store, { now: () => clock.now, interval: 10 * MINUTE, forget: () => {} });
  const meta = store.create('My site', site('v1'));
  /** The titles of the project's versions, newest first. */
  const titles = async () => {
    const shown = [];
    for (const version of await safety.versions(meta.id)) shown.push(JSON.parse((await safety.versionText(version.key))!).pages.home.title);
    return shown;
  };
  return { store, vault, clock, safety, meta, titles };
}

describe('earlier versions of a local project', () => {
  it('keeps one after a save once the newest is 10 minutes old', async () => {
    const { store, clock, safety, meta, titles } = setup();
    await safety.keep(meta.id, json('v1'));
    store.save(meta.id, site('v2'));
    clock.now += 9 * MINUTE;
    await safety.keep(meta.id, json('v2'));
    expect(await titles()).toEqual(['v1']);
    clock.now += MINUTE;
    await safety.keep(meta.id, json('v2'));
    expect(await titles()).toEqual(['v2', 'v1']);
  });

  it('keeps one at once when forced, before the document is replaced', async () => {
    const { safety, meta, titles } = setup();
    await safety.keep(meta.id, json('v1'));
    await safety.keep(meta.id, json('v2'), true);
    expect(await titles()).toEqual(['v2', 'v1']);
  });

  it('keeps no version the same as the newest', async () => {
    const { clock, safety, meta, titles } = setup();
    await safety.keep(meta.id, json('v1'));
    clock.now += DAY;
    await safety.keep(meta.id, json('v1'));
    await safety.keep(meta.id, json('v1'), true);
    expect(await titles()).toEqual(['v1']);
  });

  it('keeps versions of a linked project too, since the editor asks only while it is not syncing; none of one that is gone', async () => {
    const { store, safety, meta, titles } = setup();
    store.setRemote(meta.id, { userId: 'u', projectId: 'p', configuration: 'main', head: 'r', syncedLocalRevision: 1 });
    await safety.keep(meta.id, json('v1'), true);
    await safety.keep('missing', json('v2'), true);
    expect(await titles()).toEqual(['v1']);
  });

  it('counts a version\'s size in bytes, not characters', async () => {
    const { safety, meta } = setup();
    const text = json('Café ✓');
    await safety.keep(meta.id, text);
    expect((await safety.versions(meta.id))[0]?.bytes).toBe(new TextEncoder().encode(text).length);
  });

  it('prunes by the policy after each version it keeps', async () => {
    const { clock, safety, meta } = setup();
    for (let n = 0; n < POLICY.perProject + 2; n++) {
      await safety.keep(meta.id, json(`v${n}`), true);
      clock.now += MINUTE;
    }
    expect(await safety.versions(meta.id)).toHaveLength(POLICY.perProject);
  });

  it('pauses when the browser\'s storage stays full, and goes on once there is room', async () => {
    let full = true;
    const memory = memoryVault();
    const vault: Vault = {
      ...memory,
      addVersion: (...args) => (full ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : memory.addVersion(...args)),
    };
    const { safety, meta, titles } = setup(vault);
    await safety.keep(meta.id, json('v1'));
    expect(safety.paused()).toBe(true);
    full = false;
    await safety.keep(meta.id, json('v2'));
    expect(safety.paused()).toBe(false);
    expect(await titles()).toEqual(['v2']);
  });

  it('catches any other failure, without pausing', async () => {
    const vault: Vault = { ...memoryVault(), listVersions: () => Promise.reject(new Error('closed')) };
    const { safety, meta } = setup(vault);
    await expect(safety.keep(meta.id, json('v1'))).resolves.toBeUndefined();
    expect(safety.paused()).toBe(false);
  });

  it('runs one keep at a time, so two saves close together keep one version', async () => {
    const { safety, meta, titles } = setup();
    await Promise.all([safety.keep(meta.id, json('v1')), safety.keep(meta.id, json('v1'))]);
    expect(await titles()).toEqual(['v1']);
  });

  it('drops versions past their age when swept, keeping each project\'s newest', async () => {
    const { clock, safety, meta, titles } = setup();
    await safety.keep(meta.id, json('v1'));
    await safety.keep(meta.id, json('v2'), true);
    clock.now += POLICY.maxAge + 1;
    await safety.sweep();
    expect(await titles()).toEqual(['v2']);
  });
});

describe('getSafety', () => {
  it('is null where the browser gives no IndexedDB, so deleting asks twice as before', async () => {
    expect(globalThis.indexedDB).toBeUndefined();
    expect(await getSafety(new ProjectStore(memoryStorage()), () => {})).toBeNull();
  });
});
