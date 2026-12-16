/**
 * Saved projects: each one is a whole site document under its own localStorage key, plus one index
 * that lists them by name. Kept apart from the UI so it can be tested against a fake storage.
 *
 * Keys:
 * - `portfolio-builder-projects`: the index, `{ version: 1, projects: ProjectMeta[] }`.
 * - `portfolio-builder-project:<id>`: one project's serialized document.
 * - `portfolio-builder-last-project`: the id opened last, so a reload reopens it.
 * - `portfolio-builder-document`: the single save slot from before projects existed. Moved into a
 *   project named "My site" the first time the store opens, then removed.
 */

import { createUniqueId, parseDocument, serializeDocument, type SiteDocument } from '@portfolio-blog/document';

export const INDEX_KEY = 'portfolio-builder-projects';
export const PROJECT_KEY_PREFIX = 'portfolio-builder-project:';
export const LAST_PROJECT_KEY = 'portfolio-builder-last-project';
export const LEGACY_KEY = 'portfolio-builder-document';
export const LEGACY_PROJECT_NAME = 'My site';
/** The id of a project opened when nothing could be written, so it is in no index. */
export const UNSAVED_PROJECT_ID = 'unsaved';

export interface ProjectMeta {
  id: string;
  name: string;
  /** Milliseconds since the epoch, for sorting and "edited 5 minutes ago". */
  createdAt: number;
  updatedAt: number;
  /**
   * Goes up by one on every save of the document, so a tab can tell that another tab saved newer
   * work since it last read or wrote the project. Missing from indexes written before it existed: read as 0.
   */
  revision?: number;
  /** The account project this one is kept in sync with, when it is linked to one (see `sync.ts`). */
  remote?: RemoteLink;
}

/**
 * Where a project lives in the account, and how far this device has sent it there. The device's copy stays the
 * source of truth; the account's is a replica that `sync.ts` keeps up to date.
 */
export interface RemoteLink {
  /** The account it belongs to: it is never sent to another one signed in on this device. */
  userId: string;
  projectId: string;
  /** The configuration shown and pushed to (`main`, `dark-theme`...). */
  configuration: string;
  /** The configuration's revision this copy is based on: the If-Match of the next push. */
  head: string;
  /** The local `revision` that `head` holds; anything saved after it is not in the account yet. */
  syncedLocalRevision: number;
}

/**
 * What a save did:
 * - `saved`: written; `revision` is the project's revision now.
 * - `deleted`: the project is gone from the index (deleted in another tab), so nothing was written.
 * - `conflict`: another save moved the project past the revision the caller expected, so nothing
 *   was written; `revision` is the newer one.
 */
export type SaveResult =
  | { status: 'saved'; revision: number }
  | { status: 'deleted' }
  | { status: 'conflict'; revision: number };

/** A project's revision, treating one from before revisions existed as 0. */
export function revisionOf(meta: ProjectMeta): number {
  return meta.revision ?? 0;
}

/** The part of the Web Storage API the store needs. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A storage that lives only as long as the page: used when localStorage is unavailable. */
export function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

/** A name with surrounding space trimmed, or the fallback when nothing is left. */
export function cleanName(name: string, fallback = 'Untitled project'): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  return trimmed === '' ? fallback : trimmed.slice(0, 80);
}

/** `name`, or `name 2`, `name 3`... so it differs from every name in `taken` (compared ignoring case). */
export function uniqueName(name: string, taken: readonly string[]): string {
  const lower = new Set(taken.map((existing) => existing.toLowerCase()));
  if (!lower.has(name.toLowerCase())) return name;
  const base = name.replace(/ \d+$/, '');
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

/** "just now", "5 minutes ago", "3 days ago", or a date for anything older than a month. */
export function describeAge(then: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return new Date(then).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function isRemoteLink(value: unknown): value is RemoteLink {
  if (typeof value !== 'object' || value === null) return false;
  const link = value as Record<string, unknown>;
  return typeof link.userId === 'string' && typeof link.projectId === 'string' && typeof link.configuration === 'string'
    && typeof link.head === 'string' && typeof link.syncedLocalRevision === 'number';
}

function isMeta(value: unknown): value is ProjectMeta {
  if (typeof value !== 'object' || value === null) return false;
  const meta = value as Record<string, unknown>;
  return typeof meta.id === 'string' && meta.id !== '' && typeof meta.name === 'string'
    && typeof meta.createdAt === 'number' && typeof meta.updatedAt === 'number'
    && (meta.revision === undefined || typeof meta.revision === 'number');
}

/**
 * The project without a damaged link. A local project must never be lost over sync's metadata: dropping the whole
 * entry would remove it from the index at the next write, and leave its document unlisted.
 */
function withSoundLink(meta: ProjectMeta): ProjectMeta {
  if (meta.remote === undefined || isRemoteLink(meta.remote)) return meta;
  const { remote: _damaged, ...rest } = meta;
  return rest;
}

export class ProjectStore {
  constructor(private readonly storage: StorageLike, private readonly now: () => number = Date.now) {}

  /** Every project, most recently edited first. A damaged index reads as empty rather than throwing. */
  list(): ProjectMeta[] {
    let raw: unknown;
    try {
      raw = JSON.parse(this.storage.getItem(INDEX_KEY) ?? 'null');
    } catch {
      return [];
    }
    const projects = (raw as { projects?: unknown } | null)?.projects;
    if (!Array.isArray(projects)) return [];
    const seen = new Set<string>();
    return projects
      .filter((meta): meta is ProjectMeta => isMeta(meta) && !seen.has(meta.id) && Boolean(seen.add(meta.id)))
      .map(withSoundLink)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): ProjectMeta | undefined {
    return this.list().find((meta) => meta.id === id);
  }

  /** The project's document as stored, or null if it has none. */
  json(id: string): string | null {
    return this.storage.getItem(PROJECT_KEY_PREFIX + id);
  }

  /** The project's document, or null if it is missing or does not parse. */
  load(id: string): SiteDocument | null {
    const stored = this.json(id);
    return stored ? parseDocument(stored) : null;
  }

  /**
   * Writes the project's document, marks it edited now and moves its revision up by one.
   *
   * Writes nothing when the project is no longer in the index (another tab deleted it: writing would
   * leave a document no project lists, and the caller should not say the work is saved), or when
   * `expectedRevision` is given and differs from the stored one (another tab saved newer work, which
   * this write would silently replace). Leave `expectedRevision` out to overwrite regardless.
   *
   * Throws what the storage throws (a full quota, most often), so the caller can say the save failed.
   */
  save(id: string, doc: SiteDocument, expectedRevision?: number): SaveResult {
    const current = this.get(id);
    if (!current) return { status: 'deleted' };
    if (expectedRevision !== undefined && revisionOf(current) !== expectedRevision) {
      return { status: 'conflict', revision: revisionOf(current) };
    }
    const json = serializeDocument(doc);
    if (json === null) throw new Error('The document could not be serialized.');
    const revision = revisionOf(current) + 1;
    this.storage.setItem(PROJECT_KEY_PREFIX + id, json);
    this.update(id, (meta) => ({ ...meta, updatedAt: this.now(), revision }));
    return { status: 'saved', revision };
  }

  /**
   * Adds a project holding `doc`. The name is made unique among the existing projects. With `remote`, it is a
   * project from the account, linked to it as synced at its first revision.
   */
  create(name: string, doc: SiteDocument, remote?: RemoteLink): ProjectMeta {
    const projects = this.list();
    const id = createUniqueId('project', (candidate) => projects.some((meta) => meta.id === candidate));
    const at = this.now();
    const meta: ProjectMeta = { id, name: uniqueName(cleanName(name), projects.map((p) => p.name)), createdAt: at, updatedAt: at, revision: 1 };
    if (remote) meta.remote = { ...remote, syncedLocalRevision: 1 };
    const json = serializeDocument(doc);
    if (json === null) throw new Error('The document could not be serialized.');
    this.storage.setItem(PROJECT_KEY_PREFIX + id, json);
    this.writeIndex([meta, ...projects]);
    return meta;
  }

  /** Renames a project; the new name is made unique among the others. Returns the name it got. */
  rename(id: string, name: string): string | null {
    const others = this.list().filter((meta) => meta.id !== id).map((meta) => meta.name);
    const current = this.get(id);
    if (!current) return null;
    const next = uniqueName(cleanName(name, current.name), others);
    this.update(id, (meta) => ({ ...meta, name: next }));
    return next;
  }

  /**
   * Links a project to its account copy, or unlinks it (null). Neither its revision nor its edit time moves: the
   * document did not change, so other tabs see nothing newer to load.
   */
  setRemote(id: string, link: RemoteLink | null): void {
    this.update(id, ({ remote: _old, ...meta }) => (link ? { ...meta, remote: link } : meta));
  }

  /** A copy of a project, named "<name> copy". Null if the original cannot be read. */
  duplicate(id: string): ProjectMeta | null {
    const meta = this.get(id);
    const doc = this.load(id);
    if (!meta || !doc) return null;
    return this.create(`${meta.name} copy`, doc);
  }

  /**
   * Puts back a project removed earlier, as it was: its revision and its link too, so sync goes on from where it
   * stood. The name is made unique among the projects there now, and the id too, should another project have it.
   * Returns the project as restored.
   */
  restore(meta: ProjectMeta, json: string): ProjectMeta {
    const projects = this.list();
    const taken = (candidate: string) => projects.some((other) => other.id === candidate);
    const id = taken(meta.id) ? createUniqueId('project', taken) : meta.id;
    const restored = { ...meta, id, name: uniqueName(meta.name, projects.map((other) => other.name)) };
    this.storage.setItem(PROJECT_KEY_PREFIX + id, json);
    this.writeIndex([restored, ...projects]);
    return restored;
  }

  remove(id: string): void {
    this.storage.removeItem(PROJECT_KEY_PREFIX + id);
    this.writeIndex(this.list().filter((meta) => meta.id !== id));
    if (this.lastOpened() === id) this.storage.removeItem(LAST_PROJECT_KEY);
  }

  lastOpened(): string | null {
    return this.storage.getItem(LAST_PROJECT_KEY);
  }

  setLastOpened(id: string): void {
    try {
      this.storage.setItem(LAST_PROJECT_KEY, id);
    } catch {
      // Only a convenience; a full storage should not stop the project from opening.
    }
  }

  /**
   * Moves the old single save slot into a project, once. Returns the new project, or null when there
   * was nothing to move. The old key is removed only after the project is written.
   */
  migrateLegacy(): ProjectMeta | null {
    const stored = this.storage.getItem(LEGACY_KEY);
    if (stored === null) return null;
    const doc = parseDocument(stored);
    if (!doc) return null;
    const meta = this.create(LEGACY_PROJECT_NAME, doc);
    this.storage.removeItem(LEGACY_KEY);
    return meta;
  }

  private update(id: string, change: (meta: ProjectMeta) => ProjectMeta): void {
    this.writeIndex(this.list().map((meta) => (meta.id === id ? change(meta) : meta)));
  }

  private writeIndex(projects: ProjectMeta[]): void {
    this.storage.setItem(INDEX_KEY, JSON.stringify({ version: 1, projects }));
  }
}

/**
 * Picks the project to open at startup: the last one opened if it still loads, else the most
 * recently edited one that loads. Creates one from `fallback()` when there is none.
 */
export function openInitialProject(
  store: ProjectStore,
  fallback: () => { name: string; doc: SiteDocument },
): { meta: ProjectMeta; doc: SiteDocument } {
  try {
    store.migrateLegacy();
  } catch {
    // A full storage keeps the old slot where it is; it is tried again next time.
  }
  const projects = store.list();
  const last = store.lastOpened();
  const ordered = [...projects.filter((meta) => meta.id === last), ...projects.filter((meta) => meta.id !== last)];
  for (const meta of ordered) {
    const doc = store.load(meta.id);
    if (doc) {
      store.setLastOpened(meta.id);
      return { meta, doc };
    }
  }
  const { name, doc } = fallback();
  try {
    const meta = store.create(name, doc);
    store.setLastOpened(meta.id);
    return { meta, doc };
  } catch {
    // Nowhere to save: still open it, so the editor works for this session.
    const at = Date.now();
    return { meta: { id: UNSAVED_PROJECT_ID, name, createdAt: at, updatedAt: at }, doc };
  }
}
