import { createEmptyDocument, serializeDocument, slugify, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import {
  INDEX_KEY,
  LAST_PROJECT_KEY,
  LEGACY_KEY,
  PROJECT_KEY_PREFIX,
  ProjectStore,
  UNSAVED_PROJECT_ID,
  cleanName,
  describeAge,
  memoryStorage,
  openInitialProject,
  uniqueName,
  type RemoteLink,
} from './projects';

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}

/** A store on a fresh storage whose clock moves forward one second per read. */
function setup() {
  const storage = memoryStorage();
  let time = 1_000_000;
  const store = new ProjectStore(storage, () => (time += 1000));
  return { storage, store };
}

describe('ProjectStore', () => {
  it('creates, lists (newest edit first), loads and saves projects', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    const b = store.create('Beta', site('B'));
    expect(store.list().map((p) => p.name)).toEqual(['Beta', 'Alpha']);
    expect(store.load(a.id)?.pages.home?.title).toBe('A');

    store.save(a.id, site('A2'));
    expect(store.load(a.id)?.pages.home?.title).toBe('A2');
    expect(store.list().map((p) => p.id)).toEqual([a.id, b.id]);
  });

  it('keeps names unique, ignoring case', () => {
    const { store } = setup();
    store.create('Site', site('1'));
    expect(store.create('site', site('2')).name).toBe('site 2');
    expect(store.create('Site', site('3')).name).toBe('Site 3');
  });

  it('renames, keeping the old name for a blank one', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    store.create('Beta', site('B'));
    expect(store.rename(a.id, '  New   name ')).toBe('New name');
    expect(store.rename(a.id, '   ')).toBe('New name');
    expect(store.rename(a.id, 'beta')).toBe('beta 2');
    expect(store.rename('missing', 'x')).toBeNull();
  });

  it('duplicates a project as a separate copy', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    const copy = store.duplicate(a.id)!;
    expect(copy.name).toBe('Alpha copy');
    store.save(copy.id, site('changed'));
    expect(store.load(a.id)?.pages.home?.title).toBe('A');
  });

  it('removes a project, its document, and the last-opened mark', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    store.setLastOpened(a.id);
    store.remove(a.id);
    expect(store.list()).toEqual([]);
    expect(storage.getItem(PROJECT_KEY_PREFIX + a.id)).toBeNull();
    expect(storage.getItem(LAST_PROJECT_KEY)).toBeNull();
  });

  it('restores a removed project as it was: its id, name, times, revision and document', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    store.save(a.id, site('A2'));
    const meta = store.get(a.id)!;
    const json = store.json(a.id)!;
    store.remove(a.id);
    expect(store.restore(meta, json)).toEqual(meta);
    expect(store.list()).toEqual([meta]);
    expect(store.load(a.id)?.pages.home?.title).toBe('A2');
  });

  it('restores under a unique name, and a new id when its own is taken', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    const json = store.json(a.id)!;
    const restored = store.restore({ ...a, name: 'alpha' }, json);
    expect(restored.name).toBe('alpha 2');
    expect(restored.id).not.toBe(a.id);
    expect(store.list().map((p) => p.id).sort()).toEqual([a.id, restored.id].sort());
    expect(store.load(restored.id)?.pages.home?.title).toBe('A');
  });

  it('reads a project\'s stored text, or null when it has none', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    expect(store.json(a.id)).toBe(serializeDocument(site('A')));
    expect(store.json('missing')).toBeNull();
  });

  it('reads a damaged index as empty instead of throwing', () => {
    const { storage, store } = setup();
    storage.setItem(INDEX_KEY, '{ nope');
    expect(store.list()).toEqual([]);
    storage.setItem(INDEX_KEY, JSON.stringify({ version: 1, projects: [{ id: 'x' }, 7, null] }));
    expect(store.list()).toEqual([]);
  });

  it('counts a revision up on each save, not on a rename', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    expect(a.revision).toBe(1);
    expect(store.save(a.id, site('A2'), 1)).toEqual({ status: 'saved', revision: 2 });
    store.rename(a.id, 'Renamed');
    expect(store.get(a.id)?.revision).toBe(2);
  });

  it('refuses to save a project another tab deleted, writing nothing', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    // The other tab: same storage, its own store.
    new ProjectStore(storage).remove(a.id);
    expect(store.save(a.id, site('A2'), 1)).toEqual({ status: 'deleted' });
    expect(store.save(a.id, site('A2'))).toEqual({ status: 'deleted' });
    expect(storage.getItem(PROJECT_KEY_PREFIX + a.id)).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('refuses to replace newer work another tab saved, unless told to overwrite', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    const other = new ProjectStore(storage);
    expect(other.save(a.id, site('From the other tab'), 1)).toEqual({ status: 'saved', revision: 2 });

    // This tab still thinks the project is at revision 1.
    expect(store.save(a.id, site('From this tab'), 1)).toEqual({ status: 'conflict', revision: 2 });
    expect(store.load(a.id)?.pages.home?.title).toBe('From the other tab');

    // Choosing to keep this tab's version overwrites, and moves the revision on.
    expect(store.save(a.id, site('From this tab'))).toEqual({ status: 'saved', revision: 3 });
    expect(store.load(a.id)?.pages.home?.title).toBe('From this tab');
    expect(other.save(a.id, site('Stale'), 2)).toEqual({ status: 'conflict', revision: 3 });
  });

  it('reads a project from before revisions existed as revision 0', () => {
    const { storage, store } = setup();
    storage.setItem(PROJECT_KEY_PREFIX + 'old', serializeDocument(site('Old'))!);
    storage.setItem(INDEX_KEY, JSON.stringify({ version: 1, projects: [{ id: 'old', name: 'Old', createdAt: 1, updatedAt: 1 }] }));
    expect(store.get('old')?.revision).toBeUndefined();
    expect(store.save('old', site('New'), 1)).toEqual({ status: 'conflict', revision: 0 });
    expect(store.save('old', site('New'), 0)).toEqual({ status: 'saved', revision: 1 });
  });

  it('lets a failed write throw so the editor can say so', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(() => store.save(a.id, site('B'))).toThrow();
  });
});

describe('ProjectStore remote links', () => {
  const link: RemoteLink = { userId: 'usr_a', projectId: 'prj_1', configuration: 'main', head: 'rev_1', syncedLocalRevision: 1 };

  it('round-trips a link without moving the revision or the edit time', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'));
    store.setRemote(a.id, link);
    expect(store.get(a.id)).toEqual({ ...a, remote: link });
    store.setRemote(a.id, { ...link, head: 'rev_2', syncedLocalRevision: 1 });
    expect(store.get(a.id)?.remote?.head).toBe('rev_2');
    store.setRemote(a.id, null);
    expect(store.get(a.id)).toEqual(a);
    expect('remote' in store.get(a.id)!).toBe(false);
  });

  it('keeps the link across saves, renames and other stores on the same storage', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    store.setRemote(a.id, link);
    store.save(a.id, site('A2'));
    store.rename(a.id, 'Renamed');
    const meta = new ProjectStore(storage).get(a.id);
    expect(meta?.remote).toEqual(link);
    expect(meta?.revision).toBe(2);
  });

  it('creates a project from the account, linked as synced at its first revision', () => {
    const { store } = setup();
    store.create('Alpha', site('Local'));
    const meta = store.create('Alpha', site('Remote'), { ...link, syncedLocalRevision: 7 });
    expect(meta.name).toBe('Alpha 2');
    expect(meta.remote).toEqual({ ...link, syncedLocalRevision: 1 });
    expect(store.get(meta.id)?.remote).toEqual(meta.remote);
    expect(store.load(meta.id)?.pages.home?.title).toBe('Remote');
  });

  it('keeps the link of a restored project as it was, for sync to check', () => {
    const { store } = setup();
    const a = store.create('Alpha', site('A'), link);
    const json = store.json(a.id)!;
    store.remove(a.id);
    expect(store.restore(a, json).remote).toEqual(link);
  });

  it('loads an index written before links existed, and keeps a project whose link is damaged, unlinked', () => {
    const { storage, store } = setup();
    const old = { id: 'old', name: 'Old', createdAt: 1, updatedAt: 2, revision: 3 };
    const damaged = { id: 'bad', name: 'Bad', createdAt: 1, updatedAt: 1, remote: { userId: 'usr_a' } };
    storage.setItem(INDEX_KEY, JSON.stringify({ version: 1, projects: [old, damaged] }));
    storage.setItem(PROJECT_KEY_PREFIX + 'bad', serializeDocument(site('Bad'))!);
    expect(store.list()).toEqual([old, { id: 'bad', name: 'Bad', createdAt: 1, updatedAt: 1 }]);
    // The next write keeps it, and its document still loads.
    store.create('New', site('N'));
    expect(store.get('bad')).toEqual({ id: 'bad', name: 'Bad', createdAt: 1, updatedAt: 1 });
    expect(store.load('bad')?.pages.home?.title).toBe('Bad');
  });
});

describe('openInitialProject', () => {
  it('moves the old single save slot into a project once', () => {
    const { storage, store } = setup();
    storage.setItem(LEGACY_KEY, serializeDocument(site('Old'))!);
    const opened = openInitialProject(store, () => ({ name: 'Fallback', doc: site('F') }));
    expect(opened.meta.name).toBe('My site');
    expect(opened.doc.pages.home?.title).toBe('Old');
    expect(storage.getItem(LEGACY_KEY)).toBeNull();
    expect(openInitialProject(store, () => ({ name: 'Fallback', doc: site('F') })).meta.id).toBe(opened.meta.id);
    expect(store.list()).toHaveLength(1);
  });

  it('reopens the last project, skipping ones that no longer load', () => {
    const { storage, store } = setup();
    const a = store.create('Alpha', site('A'));
    const b = store.create('Beta', site('B'));
    store.setLastOpened(a.id);
    expect(openInitialProject(store, () => ({ name: 'F', doc: site('F') })).meta.id).toBe(a.id);
    storage.setItem(PROJECT_KEY_PREFIX + a.id, 'garbage');
    expect(openInitialProject(store, () => ({ name: 'F', doc: site('F') })).meta.id).toBe(b.id);
  });

  it('creates the fallback when there are no projects', () => {
    const { store } = setup();
    const opened = openInitialProject(store, () => ({ name: 'Sample', doc: site('S') }));
    expect(opened.meta.name).toBe('Sample');
    expect(store.list().map((p) => p.id)).toEqual([opened.meta.id]);
  });

  it('opens an unsaved project when nothing can be written', () => {
    const { storage, store } = setup();
    storage.setItem = () => { throw new Error('QuotaExceededError'); };
    const opened = openInitialProject(store, () => ({ name: 'Sample', doc: site('S') }));
    expect(opened.meta.id).toBe(UNSAVED_PROJECT_ID);
    expect(store.save(opened.meta.id, site('S2'))).toEqual({ status: 'deleted' });
  });
});

describe('helpers', () => {
  it('cleans names', () => {
    expect(cleanName('  a  b ')).toBe('a b');
    expect(cleanName('')).toBe('Untitled project');
    expect(cleanName('x'.repeat(100))).toHaveLength(80);
  });

  it('numbers clashing names from the base', () => {
    expect(uniqueName('Site 2', ['Site', 'Site 2'])).toBe('Site 3');
  });

  it('slugs file names', () => {
    expect(slugify('My Site!', 'project')).toBe('my-site');
    expect(slugify('Café déjà vu', 'project')).toBe('cafe-deja-vu');
    expect(slugify('***', 'project')).toBe('project');
  });

  it('describes ages', () => {
    const now = 10_000_000_000;
    expect(describeAge(now - 10_000, now)).toBe('just now');
    expect(describeAge(now - 60_000, now)).toBe('1 minute ago');
    expect(describeAge(now - 3 * 3_600_000, now)).toBe('3 hours ago');
    expect(describeAge(now - 2 * 86_400_000, now)).toBe('2 days ago');
  });
});
