/**
 * @fileoverview `<dir>/.pb/`: what the folder's files were made from, so the next import knows what changed here.
 *
 * - `state.json`: where the document came from (a file, or a configuration on an account server), the SHA-256 of
 *   `base.json`, the file each item was written to with the file's SHA-256 then, and files in conflict. A cloned
 *   repository can carry a hostile one, so it is checked strictly: its paths must be ones the CLI writes.
 * - `base.json`: the document's exact bytes. A new base is written to `base.next.json` first, and replaces `base.json`
 *   only once the state names it, so a write that stops on the way leaves the state and a base it names.
 * - `assets.json`: the document's assets by id, to look up `asset:` images offline.
 * - `.gitignore`: `*`, so none of it is committed.
 */

import { createHash, randomBytes } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isRecord, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { CONFIGURATION_NAME, PROJECT_ID, REVISION_ID } from '../platform.js';
import { writeFileAtomic } from '../write.js';
import { ContentError, kindAt, readCapped, requireFolder } from './files.js';
import { isStatePath, toPosix } from './layout.js';
import type { TrackedItems } from './merge.js';

const STATE_DIR = '.pb';
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

export type Source =
  | { kind: 'file'; document: string }
  /** `folder` is the folder's random id, which keys its pushes apart from another folder's. */
  | { kind: 'api'; api: string; projectId: string; configuration: string; revision: string; folder: string };

export interface ContentState {
  version: 1;
  source: Source;
  baseSha256: string;
  items: TrackedItems;
  conflicts: string[];
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

const SHA256 = /^[0-9a-f]{64}$/;
const FOLDER_ID = /^[0-9a-f]{32}$/;
/** `<kind>/<id>`: any id a document may hold, since keys are only looked up, never printed or opened. */
const ITEM_KEY = /^(?:posts|projects)\/./su;

const text = (value: unknown, pattern = /^\P{Cc}{1,2048}$/u): value is string => typeof value === 'string' && pattern.test(value);
const hasKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function validSource(source: unknown): source is Source {
  if (hasKeys(source, ['kind', 'document'])) return source.kind === 'file' && text(source.document);
  return (
    hasKeys(source, ['kind', 'api', 'projectId', 'configuration', 'revision', 'folder']) && source.kind === 'api' && text(source.api, /^https?:\/\/[^\s\p{Cc}]{1,2040}$/u) &&
    text(source.projectId, PROJECT_ID) && text(source.configuration, CONFIGURATION_NAME) && text(source.revision, REVISION_ID) && text(source.folder, FOLDER_ID)
  );
}

/** A new folder id for a source on an account server. */
export const newFolderId = (): string => randomBytes(16).toString('hex');

/** A document as the source of a folder at `root`: its path from there, which the state must be able to hold. */
export function fileSource(root: string, document: string): Source & { kind: 'file' } {
  const source = { kind: 'file' as const, document: toPosix(relative(root, resolve(document))) };
  if (!validSource(source)) throw new ContentError(`pb cannot record the path of ${document} (a control character, or too long): move or rename it.`);
  return source;
}

/** Refuses a document larger than a read of it, or of `.pb/base.json`, takes, before anything is written or sent. */
export function requireStorable(bytes: Uint8Array, what: string): void {
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    throw new ContentError(`${what} would be larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MiB, more than pb reads back. Nothing was written.`);
  }
}

function validItems(items: unknown): items is TrackedItems {
  if (!isRecord(items)) return false;
  const entries = Object.entries(items);
  const paths = new Set<string>();
  return entries.every(([key, item]) =>
    ITEM_KEY.test(key) && hasKeys(item, ['path', 'sha256']) && isStatePath(item.path) && !item.path.endsWith('.remote.md') &&
    item.path.startsWith(key.slice(0, key.indexOf('/') + 1)) && text(item.sha256, SHA256) && !paths.has(item.path) && paths.add(item.path),
  );
}

/** Reads `state.json`'s text; anything this CLI would not have written is refused. */
function parseState(json: string): ContentState {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    data = undefined;
  }
  if (
    !hasKeys(data, ['version', 'source', 'baseSha256', 'items', 'conflicts']) || data.version !== 1 || !validSource(data.source) ||
    !text(data.baseSha256, SHA256) || !validItems(data.items) || !Array.isArray(data.conflicts) || !data.conflicts.every(isStatePath)
  ) {
    throw new ContentError(`${STATE_DIR}/state.json is not one pb wrote; remove ${STATE_DIR}/ and export again`);
  }
  return data as unknown as ContentState;
}

/** The folder's state and the bytes of its base document, or null for a folder pb has not written to. */
export async function readState(root: string): Promise<{ state: ContentState; base: Uint8Array } | null> {
  const dir = join(root, STATE_DIR);
  if ((await kindAt(dir)) === null) return null;
  await requireFolder(dir, `${STATE_DIR}/`);
  // State is written last: without it, nothing else there counts.
  if ((await kindAt(join(dir, 'state.json'))) === null) return null;
  const label = `${STATE_DIR}/state.json`;
  const state = parseState(new TextDecoder().decode(await readCapped(join(dir, 'state.json'), MAX_DOCUMENT_BYTES, label)));
  // The state may name the next base, when a write stopped before it replaced the last one.
  for (const name of ['base.json', 'base.next.json']) {
    if ((await kindAt(join(dir, name))) === null) continue;
    const base = await readCapped(join(dir, name), MAX_DOCUMENT_BYTES, `${STATE_DIR}/${name}`);
    if (sha256(base) === state.baseSha256) return { state, base };
  }
  throw new ContentError(`${STATE_DIR}/base.json is not the document ${label} names; remove ${STATE_DIR}/ and export or pull again`);
}

/** The document's assets by id, with what an offline check or a preview needs. */
function assetIndex(doc: SiteDocument): Record<string, Pick<AssetRef, 'type' | 'url' | 'width' | 'height' | 'mimeType'>> {
  return Object.fromEntries(
    Object.values(doc.assets ?? {}).map(({ id, type, url, width, height, mimeType }) => [id, { type, url, width, height, mimeType }]),
  );
}

/** Writes `.pb/`: the next base, then the state that names it, which commits both; then the base is moved into place. */
export async function writeState(root: string, state: ContentState, base: Uint8Array, doc: SiteDocument): Promise<void> {
  const dir = join(root, STATE_DIR);
  await requireFolder(dir, `${STATE_DIR}/`, true);
  const write = (name: string, content: string | Uint8Array) => writeFileAtomic(join(dir, name), content, root, `${STATE_DIR}/${name}`);
  await write('.gitignore', '*\n');
  await write('base.next.json', base);
  await write('state.json', `${JSON.stringify(state, null, 2)}\n`);
  await rename(join(dir, 'base.next.json'), join(dir, 'base.json'));
  await write('assets.json', `${JSON.stringify(assetIndex(doc), null, 2)}\n`);
}
