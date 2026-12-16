import { createEmptyDocument } from '@portfolio-blog/document';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalSafety } from './local-safety';
import { memoryVault } from './local-vault';
import { createProjectsMenu } from './projects-menu';
import { ProjectStore, memoryStorage } from './projects';

/** The Projects menu over a store holding "My site", open, whose save delay `flushSave` ends as `saved` says. */
function setup(saved: boolean) {
  const store = new ProjectStore(memoryStorage());
  const meta = store.create('My site', createEmptyDocument());
  const vault = memoryVault();
  const safety = createLocalSafety(vault, store, { interval: 0, forget: () => {} });
  const menu = createProjectsMenu({
    store,
    project: () => meta,
    setProject: () => {},
    flushSave: () => saved,
    cancelSave: () => {},
    openInEditor: () => {},
    forgetProject: () => {},
    safety: () => safety,
    notices: { list: () => [], dismiss: () => {}, show: () => 0 },
  });
  return { store, vault, meta, menu };
}

describe('deleting the open project', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('moves it to Recently deleted once its edits are saved', async () => {
    // Where the focus goes after is the browser tests' to check.
    vi.stubGlobal('document', { querySelector: () => null });
    const { store, vault, meta, menu } = setup(true);
    await menu.deleteProject(meta.id);
    expect(store.get(meta.id)).toBeUndefined();
    expect((await vault.listTrash()).map((entry) => entry.meta.id)).toEqual([meta.id]);
    await Promise.resolve();
  });

  it('keeps it, and asks before deleting it for good, while the tab holds edits storage does not', async () => {
    const { store, vault, meta, menu } = setup(false);
    await menu.deleteProject(meta.id);
    expect(store.get(meta.id)).toEqual(meta);
    expect(await vault.listTrash()).toEqual([]);
    expect(menu.error()).toBe('My site could not be moved to Recently deleted, so deleting it cannot be undone. Delete it for good, or keep it.');
    expect(menu.confirmDelete()).toBe(meta.id);
  });
});
