/**
 * Keeps linked projects in step with their copies in the account (pb-api), beside the local store rather than
 * behind it: `ProjectStore` stays the synchronous source of truth that saving.ts flushes on pagehide, and this
 * replicates it asynchronously.
 *
 * - Push: a moment after saves pause (3 s, at most 30 s after the first), the open project's newest revision is
 *   sent with If-Match on the head it is based on. One tab pushes a project at a time (Web Lock `pb-sync:<id>`).
 *   A head that moved (412) is the `remote-newer` conflict: "Load newer version" shows the account's head an Undo
 *   away, "Keep this tab's version" pushes again on top of it (the other stays in the history).
 * - Pull: when a project opens, when the tab gets focus and every minute, with If-None-Match. A tab with nothing
 *   unsent takes the newer head silently; one with unsent work gets the conflict.
 * - Offline: failures back off and the `online` event retries. Nothing is pushed on pagehide: the next start
 *   pushes every project saved past the revision it last sent.
 * - A project linked to another account than the one signed in is never pushed or pulled.
 */

import type { SiteDocument } from '@portfolio-blog/document';
import { describeError, isApiError, type ApiError } from './api/client';
import { MAIN_CONFIGURATION, type RemoteProjects } from './api/remote-projects';
import { revisionOf, type ProjectMeta, type ProjectStore, type RemoteLink } from './projects';
import type { RemoteConflictActions } from './saving';

export const PUSH_DELAY_MS = 3_000;
export const PUSH_MAX_WAIT_MS = 30_000;
export const PULL_INTERVAL_MS = 60_000;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

export const SYNCED = 'Synced';
export const SYNCING = 'Syncing…';
export const OFFLINE = 'Offline: syncs once you are back online';
export const NOT_LINKED = 'On this device only';

export interface SyncClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

/** The part of the Web Locks API sync needs: a lock taken only when no other tab holds it. */
export interface SyncLocks {
  request<T>(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface SyncDeps {
  remote: RemoteProjects;
  store: ProjectStore;
  /** The signed-in account: only projects linked to it are synced. */
  userId: string;
  /** The open project, as the editor holds it (its `remote` is read from the store, which other tabs update). */
  project(): ProjectMeta;
  /** Whether the tab holds edits not yet saved locally, or a drag is in progress. */
  editing(): boolean;
  /** Writes edits still waiting for the save delay. */
  flushSave(): void;
  /** Shows a document from the account in place of the open one, an Undo away; it is saved already as `meta`. */
  showRemote(doc: SiteDocument, meta: ProjectMeta): void;
  /** Opens `meta` afresh, with no undo history: another configuration of the same project. */
  openProject(meta: ProjectMeta, doc: SiteDocument): void;
  setStatus(text: string | null): void;
  setConflict(kind: 'remote-newer' | 'remote-deleted' | null, actions?: RemoteConflictActions): void;
  /** Says something in the editor's polite live region. */
  announce(message: string, tone?: 'info' | 'error'): void;
  /** The session ended (401): the account UI shows signed out, and syncing stops. */
  signedOut(): void;
  /** A project's link changed (a push moved its head, an upload linked it): the menus showing it read it again. */
  linkChanged?(): void;
  clock?: SyncClock;
  locks?: SyncLocks | null;
  online?(): boolean;
}

/** Why a push or pull did not finish, for the caller that waits on it (switching configurations, restoring). */
export class SyncError extends Error {}

export type ProjectSync = ReturnType<typeof createProjectSync>;

/** Idempotency keys are 1 to 128 letters, digits and `. _ : / -`. */
function key(...parts: string[]): string {
  return parts.join(':').replace(/[^A-Za-z0-9._:/-]/g, '-').slice(0, 128);
}

export function createProjectSync(deps: SyncDeps) {
  const { remote, store } = deps;
  const clock: SyncClock = deps.clock ?? {
    now: Date.now,
    setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
    clearTimeout: (timer) => globalThis.clearTimeout(timer as number),
  };
  const online = deps.online ?? (() => navigator.onLine);
  /** Projects this tab is pushing now, so one tab never sends the same project twice at once. */
  const pushing = new Set<string>();
  let pushTimer: unknown = null;
  /** When the first push still waiting was asked for, so a steady stream of saves still syncs every 30 s. */
  let waitingSince: number | null = null;
  let retryTimer: unknown = null;
  let failures = 0;
  let pullTimer: unknown = null;
  /** The head the account moved to, while the open project has a remote-newer conflict. */
  let theirHead: string | null = null;
  let conflicted = false;
  let stopped = false;

  /** Links (or relinks) a project, and lets the UI showing the link know. */
  function setLink(id: string, link: RemoteLink) {
    store.setRemote(id, link);
    deps.linkChanged?.();
  }

  /** The open project's link to this account, as the store has it now. */
  function linkOf(id: string): { meta: ProjectMeta; link: RemoteLink } | null {
    const meta = store.get(id);
    const link = meta?.remote;
    return meta && link && link.userId === deps.userId ? { meta, link } : null;
  }

  const isOpen = (id: string) => deps.project().id === id;
  const unsent = (meta: ProjectMeta, link: RemoteLink) => revisionOf(meta) > link.syncedLocalRevision;

  /** The status line's sync part for the open project, when nothing more pressing is shown. */
  function showSettled() {
    if (conflicted) return;
    const linked = linkOf(deps.project().id);
    if (!linked) deps.setStatus(store.get(deps.project().id)?.remote ? 'Linked to another account: not synced' : NOT_LINKED);
    else deps.setStatus(unsent(linked.meta, linked.link) ? SYNCING : SYNCED);
  }

  /** Runs `task` holding the project's lock, or returns 'busy' when another tab (or this one) holds it. */
  async function withLock<T>(id: string, task: () => Promise<T>): Promise<T | 'busy'> {
    if (pushing.has(id)) return 'busy';
    pushing.add(id);
    try {
      if (!deps.locks) return await task();
      return await deps.locks.request<T | 'busy'>(`pb-sync:${id}`, { ifAvailable: true }, (lock) => (lock ? task() : Promise.resolve('busy')));
    } finally {
      pushing.delete(id);
    }
  }

  /**
   * Writes the account's `doc` as the project's newest local revision, linked as synced at `head`. The caller shows
   * it, then calls `deps.linkChanged`: the menus must not offer the new link before the editor shows its document.
   */
  function adopt(id: string, link: RemoteLink, doc: SiteDocument, head: string): ProjectMeta | null {
    let result;
    try {
      result = store.save(id, doc);
    } catch {
      deps.announce('The account’s newer version could not be kept: the browser’s storage is full.', 'error');
      return null;
    }
    if (result.status !== 'saved') return null;
    store.setRemote(id, { ...link, head, syncedLocalRevision: result.revision });
    return store.get(id) ?? null;
  }

  /** Shows a document adopted from the account, then lets the menus see its link. */
  function show(doc: SiteDocument, meta: ProjectMeta) {
    deps.showRemote(doc, meta);
    deps.linkChanged?.();
  }

  function clearConflict() {
    conflicted = false;
    theirHead = null;
    deps.setConflict(null);
  }

  /** The account's copy moved on while this tab has work it has not sent. */
  function remoteNewer(head: string, author?: string) {
    theirHead = head;
    conflicted = true;
    deps.setConflict('remote-newer', { loadNewer: () => void loadNewer(), keepThisVersion: () => void keepMine() });
    deps.setStatus('Not synced: your account has a newer version');
    deps.announce(author
      ? `${author} saved a newer version of this project to your account. Load it, or keep this version.`
      : 'Your account has a newer version of this project. Load it, or keep this version.');
  }

  function remoteDeleted() {
    conflicted = true;
    deps.setConflict('remote-deleted', { loadNewer: () => {}, keepThisVersion: () => void keepAsNew() });
    deps.setStatus('Not synced: this project was deleted from your account');
  }

  /** Answers a failed request: a conflict, a sign-out, a retry later, or a message. Returns the error's text. */
  function failed(id: string, error: unknown): string {
    if (isApiError(error, 'head-moved') && isOpen(id)) remoteNewer((error as ApiError).body?.head?.id ?? '', (error as ApiError).body?.head?.author);
    else if (isApiError(error, 'not-found') && isOpen(id)) remoteDeleted();
    else if (isApiError(error, 'unauthenticated')) deps.signedOut();
    else if (isApiError(error) && (error as ApiError).retryable) retryLater(id, error as ApiError);
    else if (isOpen(id)) {
      deps.setStatus(`Not synced: ${describeError(error)}`);
      deps.announce(`This project could not be synced: ${describeError(error)}`, 'error');
    }
    return describeError(error);
  }

  function retryLater(id: string, error: ApiError) {
    if (isOpen(id)) deps.setStatus(error.code === 'network' ? OFFLINE : `Not synced yet, trying again: ${error.detail}`);
    if (retryTimer !== null || stopped) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
    failures++;
    retryTimer = clock.setTimeout(() => {
      retryTimer = null;
      void pushAll();
    }, delay);
  }

  /**
   * Sends the project's newest local revision, if it has one the account lacks. `force` sends it even when it
   * seems sent ("keep mine" after a conflict). Throws a SyncError when it could not, for callers that wait on it.
   */
  async function push(id: string, force = false): Promise<void> {
    if (stopped) return;
    const outcome = await withLock(id, async () => {
      const linked = linkOf(id);
      if (!linked || (!force && !unsent(linked.meta, linked.link))) return;
      const { meta, link } = linked;
      const doc = store.load(id);
      if (!doc) return;
      if (isOpen(id)) deps.setStatus(SYNCING);
      const revision = revisionOf(meta);
      const pushed = await remote.push(link.projectId, link.configuration, doc, link.head, key('push', id, String(revision), link.head));
      failures = 0;
      // Another configuration may have opened meanwhile: the link is written only if it is still the one sent to.
      const current = store.get(id)?.remote;
      if (current && current.projectId === link.projectId && current.configuration === link.configuration && current.head === link.head) {
        setLink(id, { ...current, head: pushed.id, syncedLocalRevision: revision });
      }
    }).catch((error: unknown) => {
      throw new SyncError(failed(id, error));
    });
    if (outcome === 'busy') schedulePush();
    else if (isOpen(id)) showSettled();
  }

  /** Pushes every project of this account saved past the revision it last sent: what a closed tab left. */
  async function pushAll(): Promise<void> {
    for (const meta of store.list()) {
      if (stopped || (conflicted && isOpen(meta.id))) continue;
      const linked = linkOf(meta.id);
      if (linked && unsent(linked.meta, linked.link)) await push(meta.id).catch(() => {});
    }
  }

  function schedulePush() {
    if (stopped) return;
    if (pushTimer !== null) clock.clearTimeout(pushTimer);
    const started = waitingSince ?? clock.now();
    waitingSince = started;
    const delay = Math.max(0, Math.min(PUSH_DELAY_MS, started + PUSH_MAX_WAIT_MS - clock.now()));
    pushTimer = clock.setTimeout(() => {
      pushTimer = null;
      waitingSince = null;
      const id = deps.project().id;
      if (!conflicted) void push(id).catch(() => {});
    }, delay);
  }

  /** Reads the open project's head; takes it when this tab has nothing unsent, else raises the conflict. */
  async function pull(): Promise<void> {
    const id = deps.project().id;
    const linked = linkOf(id);
    if (stopped || conflicted || !linked || pushing.has(id)) return;
    let fetched;
    try {
      fetched = await remote.getDocument(linked.link.projectId, linked.link.configuration, linked.link.head);
    } catch (error) {
      failed(id, error);
      return;
    }
    if (!isOpen(id)) return;
    const current = linkOf(id);
    if (!fetched || !current || fetched.head === current.link.head) {
      showSettled();
      return;
    }
    if (deps.editing() || unsent(current.meta, current.link)) {
      remoteNewer(fetched.head);
      return;
    }
    const meta = adopt(id, current.link, fetched.doc, fetched.head);
    if (meta) show(fetched.doc, meta);
    showSettled();
  }

  /** "Load newer version": the account's head replaces the open document, which stays one Undo away. */
  async function loadNewer(): Promise<void> {
    const id = deps.project().id;
    const linked = linkOf(id);
    if (!linked) return;
    try {
      const fetched = await remote.getDocument(linked.link.projectId, linked.link.configuration);
      const meta = fetched && adopt(id, linked.link, fetched.doc, fetched.head);
      if (!fetched || !meta) return;
      clearConflict();
      show(fetched.doc, meta);
      deps.announce('Loaded the newer version from your account. Undo brings back the one you had.');
      showSettled();
    } catch (error) {
      failed(id, error);
    }
  }

  /** "Keep this tab's version": pushes it on top of the account's head; the other stays in the history. */
  async function keepMine(): Promise<void> {
    const id = deps.project().id;
    const linked = linkOf(id);
    if (!linked || theirHead === null) return;
    deps.flushSave();
    setLink(id, { ...linked.link, head: theirHead });
    clearConflict();
    try {
      await push(id, true);
      deps.announce('This version is now the latest in your account. The other one is kept in its history.');
    } catch {
      // failed() has said why, or raised the conflict again.
    }
  }

  /** "Keep as new project" after the account's copy was deleted: uploads this one as a new account project. */
  async function keepAsNew(): Promise<void> {
    const id = deps.project().id;
    const old = store.get(id)?.remote;
    clearConflict();
    try {
      await upload(id, old?.projectId);
      deps.announce('Uploaded this project to your account again.');
    } catch (error) {
      failed(id, error);
    }
  }

  /**
   * Uploads a local project as a new account project and links it. The Idempotency-Key is the project and its
   * revision, so a retry after a lost answer links the project the first try made rather than a second one.
   */
  async function upload(id: string, replacing?: string): Promise<void> {
    deps.flushSave();
    const meta = store.get(id);
    const doc = store.load(id);
    if (!meta || !doc) throw new SyncError('That project could not be read from this device.');
    const revision = revisionOf(meta);
    const idempotencyKey = replacing ? key('reupload', id, String(revision), replacing) : key('upload', id, String(revision));
    const created = await remote.createProject(meta.name, doc, idempotencyKey);
    setLink(id, { userId: deps.userId, projectId: created.project.id, configuration: MAIN_CONFIGURATION, head: created.revision.id, syncedLocalRevision: revision });
    // Saves made while the upload was on its way go up with the next push.
    if (isOpen(id)) {
      showSettled();
      schedulePush();
    }
  }

  /**
   * Shows another configuration of the open project: its work so far is saved and sent first, so nothing is left
   * behind, then the other configuration's head opens in its place. Needs the server; throws a SyncError if not.
   */
  async function switchConfiguration(name: string): Promise<void> {
    const id = deps.project().id;
    const linked = linkOf(id);
    if (!linked) throw new SyncError('This project is not in your account.');
    if (conflicted) throw new SyncError('Settle the conflict with your account’s version first.');
    deps.flushSave();
    await push(id);
    const fetched = await remote.getDocument(linked.link.projectId, name).catch((error: unknown) => {
      throw new SyncError(describeError(error));
    });
    const current = linkOf(id);
    if (!fetched || !current) return;
    const meta = adopt(id, { ...current.link, configuration: name }, fetched.doc, fetched.head);
    if (!meta) throw new SyncError('The configuration could not be kept on this device: the browser’s storage is full.');
    deps.openProject(meta, fetched.doc);
    deps.linkChanged?.();
    showSettled();
  }

  /**
   * Makes the configuration's head `revisionId`'s document, as a new revision: history is never rewritten, so a
   * restore is undone by restoring again. Unsent work is sent first, so it is in the history too.
   */
  async function restore(revisionId: string): Promise<void> {
    const id = deps.project().id;
    if (conflicted) throw new SyncError('Settle the conflict with your account’s version first.');
    deps.flushSave();
    await push(id);
    const linked = linkOf(id);
    if (!linked) throw new SyncError('This project is not in your account.');
    const { link } = linked;
    try {
      await remote.restore(link.projectId, link.configuration, revisionId, link.head, key('restore', revisionId, link.head));
      const fetched = await remote.getDocument(link.projectId, link.configuration);
      const meta = fetched && adopt(id, link, fetched.doc, fetched.head);
      if (fetched && meta) show(fetched.doc, meta);
      showSettled();
    } catch (error) {
      throw new SyncError(failed(id, error));
    }
  }

  const onOnline = () => {
    if (retryTimer !== null) clock.clearTimeout(retryTimer);
    retryTimer = null;
    failures = 0;
    void pushAll().then(pull);
  };
  const onFocus = () => void pull();

  function schedulePull() {
    pullTimer = clock.setTimeout(() => {
      void pull().finally(() => { if (!stopped) schedulePull(); });
    }, PULL_INTERVAL_MS);
  }

  return {
    /** Starts syncing: sends what earlier sessions left unsent, reads the open project's head, then keeps watch. */
    start(target: Pick<Window, 'addEventListener'> = window) {
      target.addEventListener('online', onOnline);
      target.addEventListener('focus', onFocus);
      schedulePull();
      if (!online()) showSettled();
      return pushAll().then(pull);
    },
    stop(target: Pick<Window, 'removeEventListener'> = window) {
      stopped = true;
      target.removeEventListener('online', onOnline);
      target.removeEventListener('focus', onFocus);
      for (const timer of [pushTimer, retryTimer, pullTimer]) if (timer !== null) clock.clearTimeout(timer);
      if (conflicted) clearConflict();
      deps.setStatus(null);
    },
    /** A save landed locally: the push follows once saves pause. */
    saved() {
      if (linkOf(deps.project().id) && !conflicted) {
        deps.setStatus(online() ? SYNCING : OFFLINE);
        schedulePush();
      } else showSettled();
    },
    /** Another project opened: its conflict state is not this one's, and its head is read. */
    opened() {
      conflicted = false;
      theirHead = null;
      showSettled();
      void pull();
    },
    pull,
    push,
    upload,
    switchConfiguration,
    restore,
    /** Whether the open project is linked to the signed-in account. */
    linked: () => linkOf(deps.project().id)?.link ?? null,
  };
}
