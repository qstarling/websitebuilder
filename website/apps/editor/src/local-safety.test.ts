import { createEmptyDocument, serializeDocument, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it, vi } from 'vitest';
import { createLocalSafety, getSafety, type LocalSafety, type TrashMenu } from './local-safety';
import { TRASH_DAYS } from './local-trash';
import { memoryVault, type Vault } from './local-vault';
import { POLICY } from './local-versions';
import type { Notice } from './notices';
import { ProjectStore, memoryStorage, type ProjectMeta, type StorageLike } from './projects';

const MINUTE = 60_000;
const DAY = 86_400_000;

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}

const json = (title: string) => serializeDocument(site(title))!;

/** A store holding "My site" and the safety, its clock at `clock.now`; `forgotten` lists what it forgot. */
function setup(vault: Vault = memoryVault(), storage: StorageLike = memoryStorage()) {
  const store = new ProjectStore(storage);
  const clock = { now: 100 * DAY };
  const forgotten: string[] = [];
  const safety = createLocalSafety(vault, store, { now: () => clock.now, interval: 10 * MINUTE, forget: (id) => forgotten.push(id) });
  const meta = store.create('My site', site('v1'));
  /** The titles of the project's versions, newest first. */
  const titles = async () => {
    const shown = [];
    for (const version of await safety.versions(meta.id)) shown.push(JSON.parse((await safety.versionText(version.key))!).pages.home.title);
    return shown;
  };
  return { store, vault, clock, safety, meta, titles, forgotten };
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

/** Moves a project to the trash the way the Projects menu does: kept there first, then removed. */
async function trash(store: ProjectStore, safety: LocalSafety, meta: ProjectMeta) {
  await safety.trash(meta, store.json(meta.id)!);
  store.remove(meta.id);
}

describe('restoring from the local trash', () => {
  it('puts a project back as it was, and empties its entry', async () => {
    const { store, safety, meta } = setup();
    await trash(store, safety, meta);
    expect(await safety.deleted()).toEqual([{ meta, deletedAt: 100 * DAY, purgeAt: 130 * DAY }]);

    const restored = await safety.restore(meta.id);
    expect(restored).toEqual({ meta, message: 'Restored My site.' });
    expect(store.load(meta.id)?.pages.home?.title).toBe('v1');
    expect(await safety.deleted()).toEqual([]);
  });

  it('gives it a unique name, and says so, when its name was taken meanwhile', async () => {
    const { store, safety, meta } = setup();
    await trash(store, safety, meta);
    store.create('My site', site('B'));
    const restored = await safety.restore(meta.id);
    expect(restored?.meta.name).toBe('My site 2');
    expect(restored?.message).toBe('Restored My site as My site 2.');
  });

  it('gives it a new id when another project has its id', async () => {
    const { store, safety, meta } = setup();
    await trash(store, safety, meta);
    const other = store.restore({ ...meta, name: 'Other', createdAt: 99 }, store.json(meta.id) ?? '{}');
    const restored = await safety.restore(meta.id);
    expect(restored?.meta.id).not.toBe(meta.id);
    expect(store.list().map((p) => p.id).sort()).toEqual([other.id, restored!.meta.id].sort());
  });

  it('only empties the entry when another tab restored the project already', async () => {
    const { store, safety, meta } = setup();
    await safety.trash(meta, store.json(meta.id)!);
    const restored = await safety.restore(meta.id);
    expect(restored?.meta).toEqual(meta);
    expect(store.list()).toHaveLength(1);
    expect(await safety.deleted()).toEqual([]);
  });

  it('finds nothing to restore once the entry is gone or expired', async () => {
    const { store, safety, clock, meta } = setup();
    expect(await safety.restore('missing')).toBeNull();
    await trash(store, safety, meta);
    clock.now += TRASH_DAYS * DAY;
    expect(await safety.deleted()).toEqual([]);
    expect(await safety.restore(meta.id)).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('restores the project when its entry cannot be emptied, which a later restore empties', async () => {
    let broken = true;
    const memory = memoryVault();
    const vault: Vault = { ...memory, dropTrash: (ids) => (broken ? Promise.reject(new Error('closed')) : memory.dropTrash(ids)) };
    const { store, safety, meta } = setup(vault);
    await trash(store, safety, meta);
    const { menu, shown } = fakeMenu(store);
    let refreshed = 0;
    menu.refresh = () => refreshed++;
    await safety.restoreInto(menu, meta.id);
    expect(store.list()).toEqual([meta]);
    expect(refreshed).toBe(1);
    expect(shown.map((notice) => notice.message)).toEqual(['Restored My site.']);
    broken = false;
    await safety.restore(meta.id);
    expect(store.list()).toEqual([meta]);
    expect(await safety.deleted()).toEqual([]);
  });

  it('keeps the entry when the project cannot be written back', async () => {
    const storage = memoryStorage();
    let full = false;
    const { store, safety, meta } = setup(memoryVault(), {
      ...storage,
      setItem(key, value) {
        if (full) throw new DOMException('full', 'QuotaExceededError');
        storage.setItem(key, value);
      },
    });
    await trash(store, safety, meta);
    full = true;
    await expect(safety.restore(meta.id)).rejects.toThrow('full');
    expect(store.list()).toEqual([]);
    expect(await safety.deleted()).toHaveLength(1);
  });

  it('lists the newest deletion first', async () => {
    const { store, safety, clock, meta } = setup();
    const b = store.create('B', site('B'));
    await trash(store, safety, meta);
    clock.now += 1000;
    await trash(store, safety, b);
    expect((await safety.deleted()).map((e) => e.meta.name)).toEqual(['B', 'My site']);
  });
});

describe('sweeping the local trash', () => {
  it('removes expired entries for good, forgetting their publishing settings', async () => {
    const { store, safety, clock, vault, forgotten, meta: old } = setup();
    await trash(store, safety, old);
    clock.now += 20 * DAY;
    const recent = store.create('Recent', site('R'));
    await trash(store, safety, recent);
    clock.now += 11 * DAY;
    await safety.sweep();
    expect((await vault.listTrash()).map((e) => e.meta.id)).toEqual([recent.id]);
    expect(forgotten).toEqual([old.id]);
  });

  it('removes the versions of a project deleted for good, keeping those of one restored or still restorable', async () => {
    const { store, safety, clock, vault, meta: old } = setup();
    const back = store.create('Back', site('B'));
    const recent = store.create('Recent', site('R'));
    for (const meta of [old, back, recent]) await safety.keep(meta.id, store.json(meta.id)!);
    await trash(store, safety, old);
    await trash(store, safety, back);
    await safety.restore(back.id);
    clock.now += 20 * DAY;
    await trash(store, safety, recent);
    clock.now += 11 * DAY;
    await safety.sweep();
    expect((await vault.listVersions()).map((v) => v.projectId).sort()).toEqual([back.id, recent.id].sort());
  });

  it('forgets nothing of a project that is back in the list, though its entry lingered', async () => {
    const { store, safety, clock, vault, forgotten, meta } = setup();
    await safety.trash(meta, store.json(meta.id)!);
    clock.now += TRASH_DAYS * DAY;
    await safety.sweep();
    expect(await vault.listTrash()).toEqual([]);
    expect(forgotten).toEqual([]);
  });
});

/** A Projects menu that records what it is asked to show and focus. */
function fakeMenu(store: ProjectStore, open = true) {
  const shown: Omit<Notice, 'id'>[] = [];
  const focused: string[] = [];
  const refused: string[] = [];
  const menu: TrashMenu = {
    notices: { list: () => [], dismiss: () => {}, show: (notice) => shown.push(notice) },
    isOpen: () => open,
    refresh: () => {},
    remove: (id) => store.remove(id),
    refuse: (message) => refused.push(message),
    focus: (selector) => focused.push(selector),
  };
  return { menu, shown, focused, refused };
}

describe('deleting from the Projects menu into Recently deleted', () => {
  it('keeps the project, removes it, offers Undo and moves focus to Recently deleted', async () => {
    const { store, safety, meta } = setup();
    const { menu, shown, focused } = fakeMenu(store);
    await safety.moveToTrash(menu, meta);
    expect(store.list()).toEqual([]);
    expect(shown.map((notice) => notice.message)).toEqual(['Moved My site to Recently deleted.']);
    expect(focused).toEqual(['.recently-deleted summary']);

    shown[0]!.action!.run();
    await vi.waitFor(() => expect(store.list()).toEqual([meta]));
    expect(shown.map((notice) => notice.message)).toContain('Restored My site.');
    expect(focused).toContain(`[data-project-id="${meta.id}"] button:not(:disabled)`);
  });

  it('says a linked project stays in the account', async () => {
    const { store, safety, meta } = setup();
    store.setRemote(meta.id, { userId: 'u', projectId: 'p', configuration: 'main', head: 'r', syncedLocalRevision: 1 });
    const { menu, shown } = fakeMenu(store);
    await safety.moveToTrash(menu, store.get(meta.id)!);
    expect(shown[0]?.message).toBe('Moved My site to Recently deleted. It stays in your account.');
  });

  it('leaves the project where it is, and asks first, when it cannot be kept', async () => {
    const full: Vault = { ...memoryVault(), putTrash: () => Promise.reject(new Error('closed')) };
    const { store, safety, meta } = setup(full);
    const { menu, shown, refused } = fakeMenu(store);
    await safety.moveToTrash(menu, meta);
    expect(store.list()).toEqual([meta]);
    expect(refused).toEqual(['My site could not be moved to Recently deleted, so deleting it cannot be undone. Delete it for good, or keep it.']);
    expect(shown).toEqual([]);
  });

  it('keeps what another tab saved while the project was being kept, so Undo brings back the newest', async () => {
    const memory = memoryVault();
    let saveMeanwhile: (() => void) | undefined;
    const vault: Vault = {
      ...memory,
      async putTrash(entry) {
        await memory.putTrash(entry);
        saveMeanwhile?.();
        saveMeanwhile = undefined;
      },
    };
    const { store, safety, meta } = setup(vault);
    saveMeanwhile = () => store.save(meta.id, site('v2'));
    await safety.moveToTrash(fakeMenu(store).menu, meta);
    expect(store.list()).toEqual([]);
    const restored = await safety.restore(meta.id);
    expect(store.load(meta.id)?.pages.home?.title).toBe('v2');
    expect(restored?.meta.revision).toBe(2);
  });

  it('focuses the Projects button after an Undo made with the dialog closed', async () => {
    const { store, safety, meta } = setup();
    const { menu, focused } = fakeMenu(store, false);
    await safety.moveToTrash(menu, meta);
    await safety.restoreInto(menu, meta.id);
    expect(focused.at(-1)).toBe('.project-switcher');
  });

  it('says so when the project cannot be written back', async () => {
    const vault: Vault = { ...memoryVault(), getTrash: () => Promise.reject(new Error('closed')) };
    const { store, safety } = setup(vault);
    const { menu, shown } = fakeMenu(store);
    await safety.restoreInto(menu, 'p');
    expect(shown).toEqual([{ tone: 'error', message: 'That project could not be restored: the browser’s storage is full or unavailable.' }]);
  });
});

describe('getSafety', () => {
  it('is null where the browser gives no IndexedDB, so deleting asks twice as before', async () => {
    expect(globalThis.indexedDB).toBeUndefined();
    expect(await getSafety(new ProjectStore(memoryStorage()), () => {})).toBeNull();
  });
});
