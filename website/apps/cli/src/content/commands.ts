/**
 * @fileoverview `pb content export` and `pb content import`: a document's posts and projects as Markdown files in a
 * folder, and back. Export records in `<dir>/.pb/` what it wrote; import applies the files to that base, merges
 * the result with the document as it is now if that changed meanwhile, checks it, and only then writes anything.
 * `pb pull` and `pb push` (sync.ts) share the reading, checking, reporting and rewriting steps here.
 */

import { resolve } from 'node:path';
import { CONTENT_KINDS, getContent, migrateDocument, type ContentItem, type SiteDocument } from '@portfolio-blog/document';
import type { Io } from '../run.js';
import { writeFileAtomic } from '../write.js';
import { checkContent } from './check.js';
import { changedFields, fileToItem, itemToFile, type FileItem, type Issue, type Issues } from './codec.js';
import {
  ContentError, MAX_FILE_BYTES, MAX_FILES, readCapped, readContentFolder, removeContentFile, requireFolder, settleFiles, writeContentFile,
  type ContentFile, type FileChange,
} from './files.js';
import { fileNameFor, itemKey, kindOf } from './layout.js';
import { applyFiles, threeWay, type Applied, type Conflict, type TrackedItems } from './merge.js';
import { formatChanges, formatIssues, reportJson, shown, summarize, type Report } from './report.js';
import { MAX_DOCUMENT_BYTES, fileSource, readState, requireStorable, sha256, writeState } from './state.js';

export interface ExportOptions {
  dir: string;
  /** Write beside files the folder's state does not know, and over files changed since they were written. */
  force?: boolean;
}

export interface ImportOptions {
  dir: string;
  /** Where to write the document; the document itself by default. */
  out?: string;
  /** Delete the items whose files were deleted. */
  delete?: boolean;
  ignoreUnknown?: boolean;
  dryRun?: boolean;
  json?: boolean;
  /** The time that decides which items are scheduled, in ms (now by default). */
  now?: number;
}

export interface LoadedDocument {
  bytes: Uint8Array;
  text: string;
  doc: SiteDocument;
}

export function parseDocument(bytes: Uint8Array, label: string): LoadedDocument {
  const text = new TextDecoder().decode(bytes);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new ContentError(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const doc = migrateDocument(data);
  if (!doc) throw new ContentError(`${label} is not a valid site document (or is from an unsupported schema version).`);
  return { bytes, text, doc };
}

const readDocument = async (path: string) => parseDocument(await readCapped(resolve(path), MAX_DOCUMENT_BYTES, path), path);

/** The document as JSON, indented as `like` was (compact when it was not), and ending as it did. */
export function formatLike(like: string, doc: SiteDocument): string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(like)?.[1];
  return `${JSON.stringify(doc, null, indent)}${like.endsWith('\n') ? '\n' : ''}`;
}

/** Runs `write`, turning a refused or failed write into a ContentError (exit 1). */
export async function writing<T>(what: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ContentError) throw error;
    throw new ContentError(`Cannot write ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The folder's state, when an export or import made it: one synced with an account server is pull's and push's. */
async function readFileState(root: string, dir: string): ReturnType<typeof readState> {
  const previous = await readState(root);
  if (previous?.state.source.kind === 'api') throw new ContentError(`${dir} is synced with ${previous.state.source.api}: use pb pull and pb push.`);
  return previous;
}

/** A document's items by `<kind>/<id>`. */
export const itemsOf = (doc: SiteDocument): Map<string, ContentItem> =>
  new Map(CONTENT_KINDS.flatMap((kind) => getContent(doc)[kind].map((item) => [itemKey(kind, item.id), item] as const)));

/**
 * Refuses, before anything is written, files the next read would refuse: one too large or whose front matter it
 * cannot read back, or more in a collection than it reads. `present` are the folder's content files before `edits`.
 */
export function requireReadable(present: Iterable<string>, edits: readonly Pick<FileChange, 'path' | 'text'>[]): void {
  const after = new Set(present);
  for (const { path, text } of edits) {
    if (text === undefined) after.delete(path);
    else if (!path.endsWith('.remote.md')) after.add(path);
  }
  const problems: string[] = [];
  for (const kind of CONTENT_KINDS) {
    const count = [...after].filter((path) => kindOf(path) === kind).length;
    if (count > MAX_FILES) problems.push(`${kind}/ would hold ${count} files, more than ${MAX_FILES}`);
  }
  for (const { path, text } of edits) {
    if (text === undefined) continue;
    const error = Buffer.byteLength(text) > MAX_FILE_BYTES ? `the file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB` : fileToItem(text, path).errors[0]?.message;
    if (error !== undefined) problems.push(`${path}: ${error}`);
  }
  if (problems.length > 0) throw new ContentError(`pb could not read back what it would write, so nothing was written: ${problems.join('; ')}.`);
}

export async function contentExport(document: string, options: ExportOptions, io: Io): Promise<number> {
  const { bytes, doc } = await readDocument(document);
  const root = resolve(options.dir);
  await requireFolder(root, options.dir, true);
  const previous = await readFileState(root, options.dir);
  const folder = await readContentFolder(root);
  const tracked = previous?.state.items ?? {};
  const known = new Set(Object.values(tracked).map((item) => item.path));
  const onDisk = new Map(folder.files.map((file) => [file.path, file.text]));
  /** Files too large or not UTF-8 (or badly named) are on disk all the same. */
  const unreadable = new Set(folder.errors.map((issue) => issue.path));
  const strangers = [...onDisk.keys(), ...unreadable].filter((path) => !known.has(path));
  if (strangers.length > 0 && !options.force) {
    throw new ContentError(`${options.dir} has files it was not exported to: ${strangers.map(shown).join(', ')}. Move them away, or pass --force to export beside them.`);
  }

  const taken = new Set([...onDisk.keys(), ...unreadable, ...known].map((path) => path.toLowerCase()));
  const items: Record<string, TrackedItems[string]> = {};
  const writes: { path: string; text: string }[] = [];
  /** Files changed here since export wrote them, which this export would overwrite or remove. */
  const edited: string[] = [];
  const editedHere = (path: string, key: string) => unreadable.has(path) || (onDisk.has(path) && sha256(onDisk.get(path)!) !== tracked[key]?.sha256);
  for (const kind of CONTENT_KINDS) {
    for (const item of getContent(doc)[kind]) {
      const key = itemKey(kind, item.id);
      let path = tracked[key]?.path;
      if (path === undefined) taken.add((path = fileNameFor(kind, item, taken)));
      const text = itemToFile(item);
      items[key] = { path, sha256: sha256(text) };
      if (onDisk.get(path) === text) continue;
      if (tracked[key] && editedHere(path, key)) edited.push(path);
      writes.push({ path, text });
    }
  }
  const stale = Object.entries(tracked).filter(([key]) => !items[key]);
  edited.push(...stale.filter(([key, item]) => editedHere(item.path, key)).map(([, item]) => item.path));
  if (edited.length > 0 && !options.force) {
    throw new ContentError(`These files changed since they were exported: ${edited.join(', ')}. Import them first, or pass --force to overwrite them.`);
  }
  const source = fileSource(root, document);
  requireReadable([...onDisk.keys(), ...unreadable], [...writes, ...stale.map(([, item]) => ({ path: item.path }))]);

  await writing(options.dir, async () => {
    for (const { path, text } of writes) await writeContentFile(root, path, text);
    for (const [, item] of stale) await removeContentFile(root, item.path);
    await writeState(root, { version: 1, source, baseSha256: sha256(bytes), items, conflicts: [] }, bytes, doc);
  });
  const content = getContent(doc);
  io.stdout(
    `Exported ${content.posts.length} post(s) and ${content.projects.length} project(s) to ${options.dir} ` +
      `(${writes.length} file(s) written, ${stale.length} removed).\n`,
  );
  return 0;
}

/** A conflict between the files and the document as it is now, as an error at the item's file. */
export function conflictIssue(conflict: Conflict, path: string, document: string): Issue {
  const what = conflict.deleted === 'ours'
    ? `was deleted here, but ${document} changed its ${conflict.fields.join(', ')}`
    : conflict.deleted === 'theirs'
      ? `was deleted from ${document}, but its ${conflict.fields.join(', ')} changed here`
      : `${conflict.fields.join(', ')} changed both here and in ${document}`;
  return { path, code: 'conflict', message: `${conflict.kind}/${conflict.id} ${what}` };
}

export async function contentImport(document: string, options: ImportOptions, io: Io): Promise<number> {
  const target = await readDocument(document);
  const root = resolve(options.dir);
  const previous = await readFileState(root, options.dir);
  // The base is what the files were made from; when the document has changed since, the two are merged below. It is
  // another document's (one import --out wrote) when the folder was last synced with that one: then the files apply.
  const source = previous?.state.source;
  const sameSource = source?.kind === 'file' && source.document === fileSource(root, document).document;
  const base = previous && sameSource && sha256(target.bytes) !== previous.state.baseSha256 ? parseDocument(previous.base, '.pb/base.json') : target;
  const { read, applied, issues } = await applyFolder(root, base.doc, previous?.state.items ?? {}, options);
  let doc = applied.doc;
  if (base !== target) {
    const merged = threeWay(base.doc, applied.doc, target.doc);
    doc = merged.doc;
    for (const conflict of merged.conflicts) {
      const path = applied.located.find((entry) => entry.kind === conflict.kind && entry.id === conflict.id)?.path ?? itemKey(conflict.kind, conflict.id);
      issues.errors.push(conflictIssue(conflict, path, document));
    }
  }
  checkChanged(doc, applied, issues);
  const notes = printReport({ changes: applied.changes, ...issues }, options, io);
  const out = options.out ?? document;
  if (issues.errors.length > 0) {
    io.stderr(`${issues.errors.length} error(s). Nothing was written.\n`);
    return 1;
  }
  if (options.dryRun) {
    notes(`Would import ${summarize(applied.changes)} into ${out}. Nothing was written.\n`);
    return 0;
  }
  const bytes = doc === target.doc ? target.bytes : new TextEncoder().encode(formatLike(target.text, doc));
  requireStorable(bytes, out);
  const outSource = fileSource(root, out);
  const rewrite = planRewrite(doc, applied, read, previous?.state.items ?? {});
  // The files first: new ones get their ids before the document has them, so a retry after a failed write gives them the same.
  await writing(options.dir, () => settleFiles(root, rewrite.files));
  if (doc !== target.doc || out !== document) await writing(out, () => writeFileAtomic(resolve(out), bytes));
  await writing(options.dir, () => writeState(root, { version: 1, source: outSource, baseSha256: sha256(bytes), items: rewrite.items, conflicts: [] }, bytes, doc));
  notes(doc === target.doc ? `Nothing to import: ${out} is up to date.\n` : `Imported ${summarize(applied.changes)} into ${out}.\n`);
  return 0;
}

export const addIssues = (to: Issues, from: Issues): void => {
  to.errors.push(...from.errors);
  to.warnings.push(...from.warnings);
};

/** The folder's content files, and the items in them; problems reading either are issues. */
export interface ReadFiles {
  files: ContentFile[];
  items: FileItem[];
  issues: Issues;
}

export async function readFileItems(root: string, ignoreUnknown: boolean): Promise<ReadFiles> {
  const folder = await readContentFolder(root);
  const issues: Issues = { errors: [...folder.errors], warnings: [...folder.warnings] };
  const items: FileItem[] = [];
  for (const file of folder.files) {
    const result = fileToItem(file.text, file.path, { ignoreUnknown });
    addIssues(issues, result);
    if (result.file) items.push(result.file);
  }
  return { files: folder.files, items, issues };
}

/** The folder's files applied to `base` (import and push): what was read, the result, and the issues of both. */
export async function applyFolder(root: string, base: SiteDocument, tracked: TrackedItems, options: { delete?: boolean; ignoreUnknown?: boolean; now?: number }) {
  const read = await readFileItems(root, options.ignoreUnknown === true);
  const applied = applyFiles(base, read.items, tracked, { delete: options.delete === true, ...(options.now === undefined ? {} : { now: options.now }) });
  addIssues(read.issues, applied);
  return { read, applied, issues: read.issues };
}

/** Checks `doc` (the files applied, and merged) at the items the files changed, unless there are errors already. */
export function checkChanged(doc: SiteDocument, applied: Applied, issues: Issues): void {
  if (issues.errors.length > 0) return;
  const changed = new Set(applied.changes.filter((change) => change.status !== 'D').map((change) => itemKey(change.kind, change.id)));
  addIssues(issues, checkContent(doc, applied.located.filter((entry) => changed.has(itemKey(entry.kind, entry.id)))));
}

/**
 * Prints a report: the changes on stdout and the issues on stderr, or all of it as JSON on stdout. Returns how to
 * print a closing note: on stdout, or on stderr when stdout is JSON.
 */
export function printReport(report: Report, options: { json?: boolean }, io: Io, base: { revision?: string } = {}): (text: string) => void {
  if (options.json) io.stdout(reportJson(report, base));
  else {
    io.stdout(formatChanges(report.changes));
    io.stderr(formatIssues(report));
  }
  return (text) => (options.json ? io.stderr(text) : io.stdout(text));
}

/**
 * What brings the files in line with `doc`, the files applied (and merged), before it is written or pushed: a file
 * without its item's id gets it, a file whose item the document changed meanwhile is written again, and one whose
 * item it deleted is removed. `items` is what the state then tracks: each item's file, and the file's SHA-256. Items
 * deleted here stay tracked until --delete deletes them, so that a later run can; not when a new file took the name,
 * since each file is one item's.
 */
export function planRewrite(doc: SiteDocument, applied: Applied, read: ReadFiles, tracked: TrackedItems): { files: FileChange[]; items: Record<string, TrackedItems[string]> } {
  const texts = new Map(read.files.map((file) => [file.path, file.text]));
  const fields = new Map(read.items.map((file) => [file.path, file.item]));
  const byKey = itemsOf(doc);
  const files: FileChange[] = [];
  const items: Record<string, TrackedItems[string]> = {};
  for (const { kind, id, path } of applied.located) {
    const key = itemKey(kind, id);
    const item = byKey.get(key);
    const was = texts.get(path)!;
    if (!item) {
      files.push({ path, was });
      continue;
    }
    const text = changedFields(fields.get(path)!, item).length > 0 ? itemToFile(item) : was;
    if (text !== was) files.push({ path, text, was });
    items[key] = { path, sha256: sha256(text) };
  }
  const paths = new Set(Object.values(items).map((item) => item.path));
  for (const change of applied.changes.filter((candidate) => candidate.needsDelete && !paths.has(candidate.path))) {
    const key = itemKey(change.kind, change.id);
    items[key] = tracked[key]!;
  }
  return { files, items };
}
