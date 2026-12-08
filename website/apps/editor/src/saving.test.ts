import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { createRoot, createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore, memoryStorage, type ProjectMeta } from './projects';
import { createSaving, type SavingDeps } from './saving';

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}

/** Saving for one project on a fresh storage, with what it told the editor recorded. */
function setup(extra: Partial<SavingDeps> = {}) {
  const storage = memoryStorage();
  const store = new ProjectStore(storage);
  const meta = store.create('Alpha', site('A'));
  const [document, setDocument] = createSignal(site('A'));
  const statuses: string[] = [];
  const saved: number[] = [];
  const created: string[] = [];
  const saving = createRoot(() => createSaving({
    store,
    persistent: true,
    project: () => meta,
    document,
    setStatus: (status) => statuses.push(status),
    refreshProjects: () => {},
    createProject: (name) => created.push(name),
    replaceDocument: setDocument,
    busy: () => false,
    downloadCopy: () => {},
    onSaved: (revision) => saved.push(revision),
    ...extra,
  }));
  return { store, meta: meta as ProjectMeta, saving, setDocument, statuses, saved, created };
}

afterEach(() => vi.useRealTimers());

describe('saving with an account', () => {
  it('tells sync of every save, with the revision written', () => {
    vi.useFakeTimers();
    const { saving, setDocument, saved, store, meta } = setup();
    saving.opened(meta);
    expect(saved).toEqual([1]);
    setDocument(site('B'));
    saving.schedule();
    vi.runAllTimers();
    expect(saved).toEqual([1, 2]);
    expect(store.load(meta.id)?.pages.home?.title).toBe('B');
  });

  it('shows how the account copy stands after the local status, once nothing local needs saying', () => {
    vi.useFakeTimers();
    const { saving, statuses } = setup();
    saving.setSyncStatus('Synced');
    expect(statuses.at(-1)).toBe('All changes saved · Synced');
    expect(saving.syncStatus()).toBe('Synced');
    saving.schedule();
    saving.setSyncStatus('Syncing…');
    // A save is waiting, so "Saving…" (the editor's) stays until it lands.
    expect(statuses.at(-1)).toBe('All changes saved · Synced');
    vi.runAllTimers();
    expect(statuses.at(-1)).toBe('All changes saved · Syncing…');
    saving.setSyncStatus(null);
    expect(statuses.at(-1)).toBe('All changes saved');
  });

  it('keeps saving locally through a remote conflict, and sends its buttons to sync', () => {
    vi.useFakeTimers();
    const { saving, setDocument, store, meta, created } = setup();
    const actions = { loadNewer: vi.fn(), keepThisVersion: vi.fn() };
    saving.setRemoteConflict('remote-newer', actions);
    expect(saving.conflict()).toBe('remote-newer');
    setDocument(site('Still saved'));
    saving.schedule();
    vi.runAllTimers();
    expect(store.load(meta.id)?.pages.home?.title).toBe('Still saved');
    // The save does not clear it: only sync knows when the account's copy is settled.
    expect(saving.conflict()).toBe('remote-newer');
    expect(saving.unsaved()).toBe(false);

    saving.loadNewer();
    saving.keepThisVersion();
    expect(actions.loadNewer).toHaveBeenCalledOnce();
    expect(actions.keepThisVersion).toHaveBeenCalledOnce();
    expect(created).toEqual([]);

    saving.setRemoteConflict('remote-deleted', actions);
    expect(saving.conflict()).toBe('remote-deleted');
    saving.setRemoteConflict(null);
    expect(saving.conflict()).toBeNull();
  });

  it('lets a conflict between tabs win over a remote one, which cannot replace it', () => {
    vi.useFakeTimers();
    const { saving, setDocument, store, meta } = setup();
    saving.setRemoteConflict('remote-newer', { loadNewer: vi.fn(), keepThisVersion: vi.fn() });
    // Another tab saves newer work while this one has an edit waiting.
    store.save(meta.id, site('Other tab'));
    setDocument(site('This tab'));
    saving.schedule();
    vi.runAllTimers();
    expect(saving.conflict()).toBe('newer');
    expect(saving.unsaved()).toBe(true);
    saving.setRemoteConflict('remote-deleted', null);
    expect(saving.conflict()).toBe('newer');
    saving.setRemoteConflict(null);
    expect(saving.conflict()).toBe('newer');
  });

  it('forgets a remote conflict when another project opens', () => {
    const { saving, meta } = setup();
    saving.setRemoteConflict('remote-newer', { loadNewer: vi.fn(), keepThisVersion: vi.fn() });
    saving.opened(meta);
    expect(saving.conflict()).toBeNull();
  });
});
