import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it, vi } from 'vitest';
import { createLocalSafety, type TrashMenu } from './local-safety';
import { TRASH_DAYS, alreadyRestored, isExpired, purgeAt, type TrashEntry } from './local-trash';
import { memoryVault, type Vault } from './local-vault';
import type { Notice } from './notices';
import { ProjectStore, memoryStorage, type ProjectMeta, type StorageLike } from './projects';

const DAY = 86_400_000;

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}

const entry = (id: string, deletedAt: number): TrashEntry => ({
  meta: { id, name: id, createdAt: 1, updatedAt: 1, revision: 1 },
  json: '{}',
  deletedAt,
});

describe('the local trash', () => {
  it('keeps an entry for 30 days', () => {
    expect(TRASH_DAYS).toBe(30);
    expect(purgeAt(entry('a', 5))).toBe(5 + 30 * DAY);
    expect(isExpired(entry('a', 0), 30 * DAY)).toBe(true);
    expect(isExpired(entry('a', 0), 30 * DAY - 1)).toBe(false);
  });

  it('knows a project another tab restored already by its id and creation time', () => {
    const meta: ProjectMeta = { id: 'p', name: 'P', createdAt: 7, updatedAt: 8 };
    expect(alreadyRestored(meta, [{ ...meta, name: 'Renamed' }])).toBe(true);
    expect(alreadyRestored(meta, [{ ...meta, createdAt: 9 }])).toBe(false);
  });
});

/** A store and the safety on fresh storage, its clock at `clock.now`. */
function setup(storage: StorageLike = memoryStorage(), vault: Vault = memoryVault()) {
  const store = new ProjectStore(storage);
  const clock = { now: 10 * DAY };
  const forgotten: string[] = [];
  const safety = createLocalSafety(vault, store, { now: () => clock.now, interval: 600_000, forget: (id) => forgotten.push(id) });
  return { store, vault, clock, safety, forgotten };
}

/** Moves a project to the trash the way the Projects menu does: kept there first, then removed. */
async function trash(store: ProjectStore, safety: ReturnType<typeof setup>['safety'], meta: ProjectMeta) {
  await safety.trash(meta, store.json(meta.id)!);
  store.remove(meta.id);
}

describe('restoring from the local trash', () => {
  it('puts a project back as it was, and empties its entry', async () => {
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
    await trash(store, safety, meta);
    expect(await safety.deleted()).toEqual([{ meta, deletedAt: 10 * DAY, purgeAt: 40 * DAY }]);

    const restored = await safety.restore(meta.id);
    expect(restored).toEqual({ meta, message: 'Restored My site.' });
    expect(store.load(meta.id)?.pages.home?.title).toBe('A');
    expect(await safety.deleted()).toEqual([]);
  });

  it('gives it a unique name, and says so, when its name was taken meanwhile', async () => {
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
    await trash(store, safety, meta);
    store.create('My site', site('B'));
    const restored = await safety.restore(meta.id);
    expect(restored?.meta.name).toBe('My site 2');
    expect(restored?.message).toBe('Restored My site as My site 2.');
  });

  it('gives it a new id when another project has its id', async () => {
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
    await trash(store, safety, meta);
    const other = store.restore({ ...meta, name: 'Other', createdAt: 99 }, store.json(meta.id) ?? '{}');
    const restored = await safety.restore(meta.id);
    expect(restored?.meta.id).not.toBe(meta.id);
    expect(store.list().map((p) => p.id).sort()).toEqual([other.id, restored!.meta.id].sort());
  });

  it('only empties the entry when another tab restored the project already', async () => {
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
    await safety.trash(meta, store.json(meta.id)!);
    const restored = await safety.restore(meta.id);
    expect(restored?.meta).toEqual(meta);
    expect(store.list()).toHaveLength(1);
    expect(await safety.deleted()).toEqual([]);
  });

  it('finds nothing to restore once the entry is gone or expired', async () => {
    const { store, safety, clock } = setup();
    expect(await safety.restore('missing')).toBeNull();
    const meta = store.create('My site', site('A'));
    await trash(store, safety, meta);
    clock.now += TRASH_DAYS * DAY;
    expect(await safety.deleted()).toEqual([]);
    expect(await safety.restore(meta.id)).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('keeps the entry when the project cannot be written back', async () => {
    const storage = memoryStorage();
    let full = false;
    const { store, safety } = setup({
      ...storage,
      setItem(key, value) {
        if (full) throw new DOMException('full', 'QuotaExceededError');
        storage.setItem(key, value);
      },
    });
    const meta = store.create('My site', site('A'));
    await trash(store, safety, meta);
    full = true;
    await expect(safety.restore(meta.id)).rejects.toThrow('full');
    expect(store.list()).toEqual([]);
    expect(await safety.deleted()).toHaveLength(1);
  });

  it('lists the newest deletion first', async () => {
    const { store, safety, clock } = setup();
    const a = store.create('A', site('A'));
    const b = store.create('B', site('B'));
    await trash(store, safety, a);
    clock.now += 1000;
    await trash(store, safety, b);
    expect((await safety.deleted()).map((e) => e.meta.name)).toEqual(['B', 'A']);
  });
});

describe('sweeping the local trash', () => {
  it('removes expired entries for good, forgetting their publishing settings', async () => {
    const { store, safety, clock, vault, forgotten } = setup();
    const old = store.create('Old', site('O'));
    await trash(store, safety, old);
    clock.now += 20 * DAY;
    const recent = store.create('Recent', site('R'));
    await trash(store, safety, recent);
    clock.now += 11 * DAY;
    await safety.sweep();
    expect((await vault.listTrash()).map((e) => e.meta.id)).toEqual([recent.id]);
    expect(forgotten).toEqual([old.id]);
  });

  it('forgets nothing of a project that is back in the list, though its entry lingered', async () => {
    const { store, safety, clock, vault, forgotten } = setup();
    const meta = store.create('My site', site('A'));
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
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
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
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'), { userId: 'u', projectId: 'p', configuration: 'main', head: 'r', syncedLocalRevision: 1 });
    const { menu, shown } = fakeMenu(store);
    await safety.moveToTrash(menu, meta);
    expect(shown[0]?.message).toBe('Moved My site to Recently deleted. It stays in your account.');
  });

  it('leaves the project where it is, and asks first, when it cannot be kept', async () => {
    const full: Vault = { ...memoryVault(), putTrash: () => Promise.reject(new Error('closed')) };
    const { store, safety } = setup(memoryStorage(), full);
    const meta = store.create('My site', site('A'));
    const { menu, shown, refused } = fakeMenu(store);
    await safety.moveToTrash(menu, meta);
    expect(store.list()).toEqual([meta]);
    expect(refused).toEqual(['My site could not be moved to Recently deleted, so deleting it cannot be undone. Delete it for good, or keep it.']);
    expect(shown).toEqual([]);
  });

  it('focuses the Projects button after an Undo made with the dialog closed', async () => {
    const { store, safety } = setup();
    const meta = store.create('My site', site('A'));
    const { menu, focused } = fakeMenu(store, false);
    await safety.moveToTrash(menu, meta);
    await safety.restoreInto(menu, meta.id);
    expect(focused.at(-1)).toBe('.project-switcher');
  });

  it('says so when the project cannot be written back', async () => {
    const vault: Vault = { ...memoryVault(), getTrash: () => Promise.reject(new Error('closed')) };
    const { store, safety } = setup(memoryStorage(), vault);
    const { menu, shown } = fakeMenu(store);
    await safety.restoreInto(menu, 'p');
    expect(shown).toEqual([{ tone: 'error', message: 'That project could not be restored: the browser’s storage is full or unavailable.' }]);
  });
});
