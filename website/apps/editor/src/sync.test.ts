import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api/client';
import type { RemoteProjects, Revision } from './api/remote-projects';
import { ProjectStore, memoryStorage, type ProjectMeta, type RemoteLink } from './projects';
import type { RemoteConflictActions } from './saving';
import { NOT_LINKED, OFFLINE, PULL_INTERVAL_MS, PUSH_DELAY_MS, PUSH_MAX_WAIT_MS, PUSH_MIN_INTERVAL_MS, SYNCED, SYNCING, createProjectSync, type SyncDeps, type SyncLocks } from './sync';

function site(title: string): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title };
  return doc;
}
const titleOf = (doc: SiteDocument | null | undefined) => doc?.pages.home?.title;

/** A clock whose timers run only when the test moves it on. */
function fakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => time,
    setTimeout(run: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { at: time + ms, run });
      return id;
    },
    clearTimeout: (id: unknown) => void timers.delete(id as number),
    /** Moves time on by `ms`, running each timer that falls due, and lets the promises they start settle. */
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        await settle();
        const due = [...timers].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].run();
      }
      time = end;
      await settle();
    },
  };
}

/** Lets the promises started so far settle: microtasks, and the macrotasks of real async work (Web Crypto). */
async function settle() {
  for (let round = 0; round < 5; round++) {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * pb-api's revision rules in memory: a push lands only on the head it names, a used Idempotency-Key returns the
 * revision it made, and queued failures are thrown first.
 */
function fakeServer() {
  const heads = new Map<string, string>();
  const docs = new Map<string, SiteDocument>();
  const keys = new Map<string, string>();
  const failures: ApiError[] = [];
  const calls: string[] = [];
  let next = 1;
  const revision = (id: string): Revision => ({
    id, projectId: 'prj_1', configurationId: 'cfg', sha256: '', size: 0, schemaVersion: 1, authorId: 'usr_a', kind: 'autosave', createdAt: '',
  });
  const add = (project: string, configuration: string, doc: SiteDocument) => {
    const id = `rev_${next++}`;
    docs.set(id, doc);
    heads.set(`${project}/${configuration}`, id);
    return id;
  };
  const failFirst = () => {
    const failure = failures.shift();
    if (failure) throw failure;
  };
  const remote = {
    async push(project: string, configuration: string, doc: SiteDocument, head: string, key: string) {
      calls.push(`push ${configuration} if-match ${head} key ${key}`);
      failFirst();
      const replay = keys.get(key);
      if (replay) return revision(replay);
      const current = heads.get(`${project}/${configuration}`);
      if (current === undefined) throw new ApiError(404, 'not-found', 'There is nothing at this address.', 'req-404');
      if (current !== head) {
        throw new ApiError(412, 'head-moved', 'The configuration has changed.', 'req-412', { code: 'head-moved', message: '', head: { id: current, createdAt: '', author: 'bo' } });
      }
      const id = add(project, configuration, doc);
      keys.set(key, id);
      return revision(id);
    },
    async getDocument(project: string, configuration: string, known?: string) {
      calls.push(`get ${configuration}${known ? ` if-none-match ${known}` : ''}`);
      failFirst();
      const head = heads.get(`${project}/${configuration}`);
      if (head === undefined) throw new ApiError(404, 'not-found', 'There is nothing at this address.', 'req-404');
      return head === known ? null : { doc: docs.get(head)!, head };
    },
    async createProject(name: string, doc: SiteDocument, key: string) {
      calls.push(`create ${name} key ${key}`);
      failFirst();
      const id = keys.get(key) ?? add('prj_new', 'main', doc);
      keys.set(key, id);
      return { project: { id: 'prj_new', name }, configuration: 'main', revision: { ...revision(id), sha256: await sha256(docs.get(id)!) } };
    },
    async restore(project: string, configuration: string, revisionId: string, head: string, key: string) {
      calls.push(`restore ${revisionId} if-match ${head} key ${key}`);
      failFirst();
      return revision(add(project, configuration, docs.get(revisionId)!));
    },
  } as unknown as RemoteProjects;
  return { remote, heads, docs, failures, calls, add };
}

/** pb-api's name for a document: the SHA-256 of its bytes, in hex. */
async function sha256(doc: SiteDocument): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(doc)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const offline = () => new ApiError(0, 'network', 'The account server could not be reached.', null);

/** Sync for a store with one open project linked to the account at `rev_1`, with what it told the editor recorded. */
function setup(options: { link?: Partial<RemoteLink> | null; locks?: SyncLocks; editing?: boolean } = {}) {
  const clock = fakeClock();
  const server = fakeServer();
  const store = new ProjectStore(memoryStorage());
  let open: ProjectMeta = store.create('Alpha', site('A1'));
  const head = server.add('prj_1', 'main', site('A1'));
  if (options.link !== null) {
    store.setRemote(open.id, { userId: 'usr_a', projectId: 'prj_1', configuration: 'main', head, syncedLocalRevision: 1, ...options.link });
  }
  const statuses: (string | null)[] = [];
  const announced: string[] = [];
  const shown: string[] = [];
  const conflicts: { kind: string | null; actions?: RemoteConflictActions }[] = [];
  const events = new Map<string, () => void>();
  let isOnline = true;
  let signedOut = 0;
  let flushed = 0;
  const deps: SyncDeps = {
    remote: server.remote,
    store,
    userId: 'usr_a',
    project: () => open,
    editing: () => options.editing ?? false,
    flushSave: () => flushed++,
    showRemote: (doc, meta) => {
      shown.push(titleOf(doc)!);
      open = meta;
    },
    openProject: (meta, doc) => {
      shown.push(`opened ${meta.remote?.configuration}: ${titleOf(doc)}`);
      open = meta;
    },
    setStatus: (text) => statuses.push(text),
    setConflict: (kind, actions) => conflicts.push({ kind, actions }),
    announce: (message) => announced.push(message),
    signedOut: () => signedOut++,
    clock,
    locks: options.locks ?? null,
    online: () => isOnline,
  };
  const sync = createProjectSync(deps);
  const target = { addEventListener: (type: string, run: () => void) => events.set(type, run), removeEventListener: (type: string) => events.delete(type) };
  /** Saves `title` locally as the tab would, and tells sync. */
  const edit = (title: string) => {
    store.save(open.id, site(title));
    sync.saved();
  };
  return {
    clock, server, store, sync, statuses, announced, shown, conflicts, events, target, edit,
    open: () => open,
    link: () => store.get(open.id)?.remote,
    setOnline: (value: boolean) => { isOnline = value; },
    signedOut: () => signedOut,
    flushed: () => flushed,
    lastConflict: () => conflicts.at(-1),
  };
}

describe('pushing', () => {
  it('sends a save once saves pause, on the head it is based on, and records the new head', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    expect(t.statuses.at(-1)).toBe(SYNCING);
    await t.clock.advance(PUSH_DELAY_MS - 1);
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toEqual([]);
    await t.clock.advance(1);
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toEqual([`push main if-match rev_1 key push:${t.open().id}:2:rev_1`]);
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 2 });
    expect(titleOf(t.server.docs.get('rev_2'))).toBe('A2');
    expect(t.statuses.at(-1)).toBe(SYNCED);
  });

  it('still sends every 30 seconds while saves keep coming', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    for (let elapsed = 0; elapsed < PUSH_MAX_WAIT_MS; elapsed += 2_000) {
      t.edit(`A${elapsed}`);
      await t.clock.advance(2_000);
    }
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toHaveLength(1);
  });

  it('keeps pushes at least 10 seconds apart, so one editor stays under pb-api\'s limit per project', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    const pushes = () => t.server.calls.filter((c) => c.startsWith('push')).length;
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(pushes()).toBe(1);
    t.edit('A3');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(pushes()).toBe(1); // the pause is over, but the last push was only 3 seconds ago
    await t.clock.advance(PUSH_MIN_INTERVAL_MS - PUSH_DELAY_MS - 1);
    expect(pushes()).toBe(1);
    await t.clock.advance(1);
    expect(pushes()).toBe(2);
    expect(titleOf(t.server.docs.get(t.link()!.head))).toBe('A3');
    // Once the gap has passed, a save waits only the usual pause.
    await t.clock.advance(PUSH_MIN_INTERVAL_MS);
    t.edit('A4');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(pushes()).toBe(3);
  });

  it('backs off while offline, and tries again at once when the browser is back online', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.server.failures.push(offline(), offline());
    t.setOnline(false);
    t.edit('A2');
    expect(t.statuses.at(-1)).toBe(OFFLINE);
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.statuses.at(-1)).toBe(OFFLINE);
    await t.clock.advance(2_000);
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toHaveLength(2);
    // The next wait is twice as long.
    await t.clock.advance(3_999);
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toHaveLength(2);
    t.setOnline(true);
    t.events.get('online')!();
    await t.clock.advance(0);
    const pushes = t.server.calls.filter((c) => c.startsWith('push'));
    expect(pushes).toHaveLength(3);
    // Every try sends the same key, so one that landed but lost its answer is not applied twice.
    expect(new Set(pushes).size).toBe(1);
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 2 });
  });

  it('retries with the same Idempotency-Key, so a push whose answer was lost lands once', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    // The server applies the push, but its answer never arrives.
    const first = t.server.remote.push;
    let lost = true;
    (t.server.remote as { push: typeof first }).push = async (...args) => {
      const revision = await first(...args);
      if (lost) {
        lost = false;
        throw offline();
      }
      return revision;
    };
    await t.clock.advance(PUSH_DELAY_MS + 2_000);
    expect(t.server.heads.get('prj_1/main')).toBe('rev_2');
    expect(t.server.docs.size).toBe(2);
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 2 });
  });

  it('leaves the push, and the pull, to the tab holding the project’s lock, and tries again later', async () => {
    let held = true;
    const names: string[] = [];
    const locks: SyncLocks = {
      request: (name, _options, callback) => {
        names.push(name);
        return callback(held ? null : {});
      },
    };
    const t = setup({ locks });
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(new Set(names)).toEqual(new Set([`pb-sync:${t.open().id}`]));
    // Neither the start's pull nor the push ran: the other tab's push may have made a head it has not linked yet,
    // which a pull here would take for someone else's newer version.
    expect(t.server.calls).toEqual([]);
    expect(t.lastConflict()).toBeUndefined();
    held = false;
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toHaveLength(1);
  });

  it('never sends or reads a project linked to another account', async () => {
    const t = setup({ link: { userId: 'usr_b' } });
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    await t.clock.advance(PULL_INTERVAL_MS);
    expect(t.server.calls).toEqual([]);
    expect(t.statuses.at(-1)).toBe('Linked to another account: not synced');
  });

  it('says a project that is not linked is on this device only', async () => {
    const t = setup({ link: null });
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    expect(t.statuses.at(-1)).toBe(NOT_LINKED);
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.server.calls).toEqual([]);
  });

  it('sends at start what an earlier session saved but did not send, for every project', async () => {
    const t = setup();
    const other = t.store.create('Beta', site('B1'));
    t.store.setRemote(other.id, { userId: 'usr_a', projectId: 'prj_1', configuration: 'beta', head: t.server.add('prj_1', 'beta', site('B1')), syncedLocalRevision: 1 });
    t.store.save(other.id, site('B2'));
    await t.sync.start(t.target as unknown as Window);
    expect(t.server.calls[0]).toMatch(/^push beta if-match rev_2 /);
    expect(t.store.get(other.id)?.remote).toMatchObject({ head: 'rev_3', syncedLocalRevision: 2 });
  });

  it('stops and says so when the session has ended', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.server.failures.push(new ApiError(401, 'unauthenticated', 'You are signed out.', 'req-401'));
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.signedOut()).toBe(1);
    t.sync.stop(t.target as unknown as Window);
    expect(t.statuses.at(-1)).toBeNull();
    expect(t.events.size).toBe(0);
  });

  it('says why a document the server refused was not synced, without retrying', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.server.failures.push(new ApiError(422, 'invalid-document', 'The document does not match the site document schema.', 'req-422'));
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS + 60_000);
    expect(t.statuses).toContain('Not synced: The document does not match the site document schema. (request ID req-422)');
    expect(t.server.calls.filter((c) => c.startsWith('push'))).toHaveLength(1);
  });
});

describe('a head that moved (412)', () => {
  /** A tab whose push finds that another device pushed first. */
  async function conflicted() {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.server.add('prj_1', 'main', site('From elsewhere'));
    t.edit('Mine');
    await t.clock.advance(PUSH_DELAY_MS);
    return t;
  }

  it('is the remote-newer conflict, and stops pushes and pulls until it is settled', async () => {
    const t = await conflicted();
    expect(t.lastConflict()?.kind).toBe('remote-newer');
    expect(t.announced.at(-1)).toContain('bo saved a newer version');
    const calls = t.server.calls.length;
    t.edit('Mine 2');
    await t.clock.advance(PULL_INTERVAL_MS);
    expect(t.server.calls.length).toBe(calls);
  });

  it('"Load newer version" shows the account’s head, an Undo away, and syncs from it', async () => {
    const t = await conflicted();
    t.lastConflict()!.actions!.loadNewer();
    await t.clock.advance(0);
    expect(t.shown).toEqual(['From elsewhere']);
    expect(titleOf(t.store.load(t.open().id))).toBe('From elsewhere');
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 3 });
    expect(t.lastConflict()?.kind).toBeNull();
    expect(t.statuses.at(-1)).toBe(SYNCED);
  });

  it('"Keep this tab’s version" pushes it on top of the account’s head, which stays in the history', async () => {
    const t = await conflicted();
    t.lastConflict()!.actions!.keepThisVersion();
    await t.clock.advance(0);
    expect(t.flushed()).toBe(1);
    expect(t.server.calls.at(-1)).toMatch(/^push main if-match rev_2 /);
    expect(t.server.heads.get('prj_1/main')).toBe('rev_3');
    expect(titleOf(t.server.docs.get('rev_3'))).toBe('Mine');
    expect(titleOf(t.server.docs.get('rev_2'))).toBe('From elsewhere');
    expect(t.lastConflict()?.kind).toBeNull();
    expect(t.announced.at(-1)).toContain('kept in its history');
  });
});

describe('a head that moved without saying where', () => {
  it('reads the head, so "keep mine" names a real revision', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.server.add('prj_1', 'main', site('Elsewhere'));
    t.server.failures.push(new ApiError(412, 'head-moved', 'The configuration has changed.', 'req-412', { code: 'head-moved', message: '' }));
    t.edit('Mine');
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.lastConflict()?.kind).toBe('remote-newer');
    t.lastConflict()!.actions!.keepThisVersion();
    await t.clock.advance(0);
    expect(t.server.calls.at(-1)).toMatch(/^push main if-match rev_2 /);
    expect(t.server.heads.get('prj_1/main')).toBe('rev_3');
  });
});

describe('going offline', () => {
  it('says once that it is offline, and once that it is back and synced', async () => {
    const t = setup();
    t.setOnline(false);
    t.store.save(t.open().id, site('Unsent'));
    t.server.failures.push(offline(), offline(), offline());
    await t.sync.start(t.target as unknown as Window);
    expect(t.statuses).toContain(OFFLINE);
    expect(t.statuses).not.toContain(SYNCING);
    await t.clock.advance(2_000 + 4_000);
    expect(t.announced.filter((message) => message.startsWith('Offline'))).toHaveLength(1);
    t.setOnline(true);
    t.events.get('online')!();
    await t.clock.advance(0);
    expect(t.announced.at(-1)).toBe('Back online: your changes are synced.');
    expect(t.statuses.at(-1)).toBe(SYNCED);
  });
});

describe('pulling', () => {
  it('takes a newer head silently when the tab has nothing unsent, and asks nothing when the head is the same', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    expect(t.server.calls).toEqual(['get main if-none-match rev_1']);
    t.server.add('prj_1', 'main', site('Newer'));
    t.events.get('focus')!();
    await t.clock.advance(0);
    expect(t.shown).toEqual(['Newer']);
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 2 });
    expect(t.lastConflict()).toBeUndefined();
    await t.clock.advance(PULL_INTERVAL_MS);
    expect(t.server.calls.at(-1)).toBe('get main if-none-match rev_2');
    expect(t.shown).toEqual(['Newer']);
  });

  it('raises the conflict instead when the tab has unsent work', async () => {
    const t = setup({ editing: true });
    t.server.add('prj_1', 'main', site('Newer'));
    await t.sync.start(t.target as unknown as Window);
    expect(t.shown).toEqual([]);
    expect(t.lastConflict()?.kind).toBe('remote-newer');
  });

  it('says the project was deleted from the account, and "Keep as new project" uploads it again', async () => {
    const t = setup();
    t.server.heads.clear();
    await t.sync.start(t.target as unknown as Window);
    expect(t.lastConflict()?.kind).toBe('remote-deleted');
    t.lastConflict()!.actions!.keepThisVersion();
    await t.clock.advance(0);
    expect(t.server.calls.at(-1)).toBe(`create Alpha key reupload:${t.open().id}:${t.open().createdAt}:prj_1`);
    // Linking waits for the document's hash (Web Crypto), which no fake clock moves.
    await vi.waitFor(() => expect(t.link()).toMatchObject({ projectId: 'prj_new', configuration: 'main', head: 'rev_2', syncedLocalRevision: 1 }));
  });

  it('clears the remote-deleted conflict when the project is opened again, as after a restore', async () => {
    const t = setup();
    const head = t.server.heads.get('prj_1/main')!;
    t.server.heads.clear();
    await t.sync.start(t.target as unknown as Window);
    expect(t.lastConflict()?.kind).toBe('remote-deleted');
    t.server.heads.set('prj_1/main', head);
    t.sync.opened();
    await t.clock.advance(0);
    expect(t.lastConflict()?.kind).toBeNull();
    expect(t.statuses.at(-1)).toBe('Synced');
  });

  it('drops what a read started before a restore found, and reads the head again once it is done', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    const head = t.server.heads.get('prj_1/main')!;
    t.server.heads.clear();
    // A read under way when the project comes back is answered 404 after the restore.
    let answer!: () => void;
    const getDocument = t.server.remote.getDocument.bind(t.server.remote);
    t.server.remote.getDocument = async (...args) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return getDocument(...args);
    };
    void t.sync.pull();
    await t.clock.advance(0);
    t.sync.opened();
    answer();
    await t.clock.advance(0);
    t.server.heads.set('prj_1/main', head);
    answer();
    await t.clock.advance(0);
    expect(t.conflicts.map((c) => c.kind)).not.toContain('remote-deleted');
    expect(t.statuses.at(-1)).toBe(SYNCED);
  });

  it('sends the edits saved while the project was deleted from the account once it is restored', async () => {
    const t = setup();
    const head = t.server.heads.get('prj_1/main')!;
    t.server.heads.clear();
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    t.server.heads.set('prj_1/main', head);
    t.sync.opened();
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.lastConflict()?.kind).toBeNull();
    expect(t.link()).toMatchObject({ head: 'rev_2', syncedLocalRevision: 2 });
    expect(t.statuses.at(-1)).toBe(SYNCED);
  });

  it('reads the head of a project when it opens', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.sync.opened();
    await t.clock.advance(0);
    expect(t.server.calls).toEqual(['get main if-none-match rev_1', 'get main if-none-match rev_1']);
  });
});

describe('uploading, configurations and restoring', () => {
  it('uploads a local project with a key that makes a retry return the same project', async () => {
    const t = setup({ link: null });
    await t.sync.upload(t.open().id);
    // Edited after an answer that was lost: the retry still finds the project the first try made.
    t.store.save(t.open().id, site('A2'));
    await t.sync.upload(t.open().id);
    const key = `upload:${t.open().id}:${t.open().createdAt}`;
    expect(t.server.calls).toEqual([`create Alpha key ${key}`, `create Alpha key ${key}`]);
    expect(t.server.docs.size).toBe(2);
    // The answer was the first try's revision, so the edit is not counted as sent: it goes up with the next push.
    expect(t.link()).toMatchObject({ userId: 'usr_a', projectId: 'prj_new', configuration: 'main', head: 'rev_2', syncedLocalRevision: 0 });
    await t.clock.advance(PUSH_DELAY_MS);
    expect(t.server.calls.at(-1)).toMatch(/^push main if-match rev_2 /);
    expect(titleOf(t.server.docs.get(t.server.heads.get('prj_new/main')!))).toBe('A2');
    expect(t.link()).toMatchObject({ syncedLocalRevision: 2 });
  });

  it('switches configuration after sending this one’s work, opening the other’s head', async () => {
    const t = setup();
    t.server.add('prj_1', 'dark-theme', site('Dark'));
    await t.sync.start(t.target as unknown as Window);
    t.store.save(t.open().id, site('Unsent'));
    await t.sync.switchConfiguration('dark-theme');
    expect(t.server.calls.slice(1)).toEqual([
      `push main if-match rev_1 key push:${t.open().id}:2:rev_1`,
      'get dark-theme',
    ]);
    expect(t.shown).toEqual(['opened dark-theme: Dark']);
    expect(t.link()).toMatchObject({ configuration: 'dark-theme', head: 'rev_2', syncedLocalRevision: 3 });
  });

  it('waits for a push already on its way before switching, so a later save still reaches the old configuration', async () => {
    const t = setup();
    t.server.add('prj_1', 'dark-theme', site('Dark'));
    await t.sync.start(t.target as unknown as Window);
    // The scheduled push of A2 is held on its way.
    const send = t.server.remote.push;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    (t.server.remote as { push: typeof send }).push = async (...args) => {
      await held;
      return send(...args);
    };
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS);
    // Meanwhile the person saves A3 and switches.
    t.store.save(t.open().id, site('A3'));
    const switching = t.sync.switchConfiguration('dark-theme');
    await t.clock.advance(0);
    expect(t.shown).toEqual([]);
    release();
    await switching;
    expect(titleOf(t.server.docs.get(t.server.heads.get('prj_1/main')!))).toBe('A3');
    expect(t.shown).toEqual(['opened dark-theme: Dark']);
    expect(t.link()).toMatchObject({ configuration: 'dark-theme' });
  });

  it('refuses to switch or restore while a conflict is unsettled, or for a project not in the account', async () => {
    const t = setup({ link: null });
    await expect(t.sync.switchConfiguration('x')).rejects.toThrow('not in your account');
    await expect(t.sync.restore('rev_1')).rejects.toThrow('not in your account');
    const c = setup({ editing: true });
    c.server.add('prj_1', 'main', site('Newer'));
    await c.sync.start(c.target as unknown as Window);
    await expect(c.sync.switchConfiguration('x')).rejects.toThrow('Settle the conflict');
    await expect(c.sync.restore('rev_1')).rejects.toThrow('Settle the conflict');
  });

  it('restores an old revision as a new one, showing it an Undo away', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    t.edit('A2');
    await t.clock.advance(PUSH_DELAY_MS);
    await t.sync.restore('rev_1');
    expect(t.server.calls.at(-2)).toBe('restore rev_1 if-match rev_2 key restore:rev_1:rev_2');
    expect(t.server.heads.get('prj_1/main')).toBe('rev_3');
    expect(t.shown).toEqual(['A1']);
    expect(t.link()).toMatchObject({ head: 'rev_3', syncedLocalRevision: 3 });
  });

  it('passes a pruned revision\'s 410 to the history, without calling it a sync failure', async () => {
    const t = setup();
    await t.sync.start(t.target as unknown as Window);
    const statuses = t.statuses.length;
    t.server.failures.push(new ApiError(410, 'revision-pruned', 'Pruned.', 'req-410'));
    await expect(t.sync.restore('rev_1')).rejects.toMatchObject({ code: 'revision-pruned' });
    expect(t.statuses.slice(statuses).filter((s) => s?.startsWith('Not synced'))).toEqual([]);
    expect(t.announced).toEqual([]);
  });
});
