/**
 * Where earlier versions and recently deleted projects are kept on this device: IndexedDB, which has far more room
 * than localStorage's 5 MB, and which the projects themselves stay out of (see saving.ts for why). `memoryVault` is
 * the same in memory, for the unit tests, which run without IndexedDB.
 *
 * Database `portfolio-builder-local`, version 1:
 * - `versions`: `{ key, projectId, savedAt, bytes, json }`, keyed by an increasing number, with an index on
 *   `[projectId, savedAt, bytes]` so the versions can be listed and pruned without reading their documents.
 * - `trash`: a TrashEntry, keyed by its project's id.
 */

import type { TrashEntry } from './local-trash';
import type { VersionInfo } from './local-versions';

export interface Vault {
  addVersion(projectId: string, savedAt: number, json: string): Promise<void>;
  /** One project's versions, or every project's, oldest first within each project. */
  listVersions(projectId?: string): Promise<VersionInfo[]>;
  getVersion(key: number): Promise<string | null>;
  dropVersions(keys: readonly number[]): Promise<void>;
  /** Resolves once the entry is written for good, so the project can then be removed. */
  putTrash(entry: TrashEntry): Promise<void>;
  listTrash(): Promise<TrashEntry[]>;
  getTrash(id: string): Promise<TrashEntry | null>;
  dropTrash(ids: readonly string[]): Promise<void>;
}

const DATABASE = 'portfolio-builder-local';
const VERSIONS = 'versions';
const TRASH = 'trash';
const BY_PROJECT = 'byProject';

/**
 * The device's vault, or null when IndexedDB is missing or will not open (some private modes, blocked site data). It
 * closes when another tab upgrades the database, so it never holds that tab up; its calls then fail, and are caught.
 */
export function openVault(): Promise<Vault | null> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DATABASE, 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(VERSIONS, { keyPath: 'key', autoIncrement: true }).createIndex(BY_PROJECT, ['projectId', 'savedAt', 'bytes']);
      db.createObjectStore(TRASH, { keyPath: 'meta.id' });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(databaseVault(db));
    };
    request.onerror = () => resolve(null);
  });
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Resolves when the transaction has committed. Rejects once it aborts, when its error is set: a failed request reaches
 * `onerror` before that, and a full storage often shows only as the abort.
 */
export function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException('The write was aborted.', 'AbortError'));
  });
}

/** The size of `json` as stored, in UTF-8 bytes. */
const byteLength = (json: string) => new TextEncoder().encode(json).length;

function databaseVault(db: IDBDatabase): Vault {
  /** Runs `use` on `name` in one transaction, resolving once it has committed. */
  async function write(name: string, use: (store: IDBObjectStore) => void): Promise<void> {
    const transaction = db.transaction(name, 'readwrite');
    use(transaction.objectStore(name));
    await committed(transaction);
  }
  const read = (name: string) => db.transaction(name, 'readonly').objectStore(name);

  return {
    addVersion: (projectId, savedAt, json) => write(VERSIONS, (store) => store.add({ projectId, savedAt, bytes: byteLength(json), json })),
    listVersions: (projectId) => new Promise((resolve, reject) => {
      const range = projectId === undefined ? undefined : IDBKeyRange.bound([projectId], [projectId, []]);
      const cursor = read(VERSIONS).index(BY_PROJECT).openKeyCursor(range);
      const found: VersionInfo[] = [];
      cursor.onsuccess = () => {
        const at = cursor.result;
        if (!at) {
          resolve(found);
          return;
        }
        const [id, savedAt, bytes] = at.key as [string, number, number];
        found.push({ key: at.primaryKey as number, projectId: id, savedAt, bytes });
        at.continue();
      };
      cursor.onerror = () => reject(cursor.error);
    }),
    getVersion: async (key) => ((await settled(read(VERSIONS).get(key))) as { json: string } | undefined)?.json ?? null,
    dropVersions: (keys) => write(VERSIONS, (store) => keys.forEach((key) => store.delete(key))),
    putTrash: (entry) => write(TRASH, (store) => store.put(entry)),
    listTrash: () => settled(read(TRASH).getAll() as IDBRequest<TrashEntry[]>),
    getTrash: async (id) => (await settled(read(TRASH).get(id) as IDBRequest<TrashEntry | undefined>)) ?? null,
    dropTrash: (ids) => write(TRASH, (store) => ids.forEach((id) => store.delete(id))),
  };
}

/** A vault in memory that refuses writes past `quota` bytes, as a full browser storage does. */
export function memoryVault(options: { quota?: number } = {}): Vault {
  const versions = new Map<number, VersionInfo & { json: string }>();
  const trash = new Map<string, TrashEntry>();
  let nextKey = 1;
  const used = () => [...versions.values()].reduce((sum, v) => sum + v.bytes, 0) + [...trash.values()].reduce((sum, e) => sum + e.json.length, 0);
  function checkRoom(bytes: number) {
    if (used() + bytes > (options.quota ?? Infinity)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  }

  return {
    async addVersion(projectId, savedAt, json) {
      const bytes = byteLength(json);
      checkRoom(bytes);
      versions.set(nextKey, { key: nextKey++, projectId, savedAt, bytes, json });
    },
    async listVersions(projectId) {
      return [...versions.values()]
        .filter((v) => projectId === undefined || v.projectId === projectId)
        .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.savedAt - b.savedAt)
        .map(({ json: _json, ...info }) => info);
    },
    getVersion: async (key) => versions.get(key)?.json ?? null,
    async dropVersions(keys) {
      keys.forEach((key) => versions.delete(key));
    },
    async putTrash(entry) {
      checkRoom(entry.json.length);
      trash.set(entry.meta.id, structuredClone(entry));
    },
    listTrash: async () => [...trash.values()].map((entry) => structuredClone(entry)),
    getTrash: async (id) => structuredClone(trash.get(id) ?? null),
    async dropTrash(ids) {
      ids.forEach((id) => trash.delete(id));
    },
  };
}
