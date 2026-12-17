/**
 * @fileoverview The content folder on disk. Reading walks exactly `<dir>/posts/*.md` and `<dir>/projects/*.md` with
 * `lstat`: a symlink anywhere is refused, never followed, and hidden files, `.remote.md` files and other extensions
 * are skipped. Writing names only paths the CLI derived itself (`isStatePath`), through `writeFileAtomic`.
 */

import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONTENT_KINDS } from '@portfolio-blog/document';
import { isInside, writeFileAtomic } from '../write.js';
import type { Issue, Issues } from './codec.js';
import { isStatePath, toNative } from './layout.js';

/** A content folder, a state file or a document that cannot be used: exit 1, with this message. */
export class ContentError extends Error {}

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILES = 5000;
const NAME = /^[a-z0-9-]{1,63}\.md$/;

export interface ContentFile {
  /** POSIX, relative to the folder: `posts/hello.md`. */
  path: string;
  /** Its text, decoded but otherwise as on disk (a BOM and CRLFs stay, so its SHA-256 is the file's). */
  text: string;
}

/** What a path is, without following a symlink; null when there is nothing. */
export async function kindAt(abs: string): Promise<'file' | 'folder' | 'link' | 'other' | null> {
  try {
    const stat = await lstat(abs);
    return stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : stat.isDirectory() ? 'folder' : 'other';
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

/** Throws unless `abs` is a real folder (not a symlink); with `create`, makes it when it is missing. */
export async function requireFolder(abs: string, label: string, create = false): Promise<void> {
  const kind = await kindAt(abs);
  if (kind === null && create) await mkdir(abs, { recursive: true });
  else if (kind === 'link') throw new ContentError(`${label} is a symlink, which pb does not follow`);
  else if (kind !== 'folder') throw new ContentError(`${label} is not a folder`);
}

/** Reads a plain file of at most `max` bytes; a symlink, or anything larger, is refused. */
export async function readCapped(abs: string, max: number, label: string): Promise<Uint8Array> {
  const kind = await kindAt(abs);
  if (kind === 'link') throw new ContentError(`${label} is a symlink, which pb does not follow`);
  if (kind !== 'file') throw new ContentError(`Cannot read ${label}: ${kind === null ? 'there is no such file' : 'it is not a file'}`);
  if ((await lstat(abs)).size > max) throw new ContentError(`${label} is larger than ${max / 1024 / 1024} MiB`);
  return new Uint8Array(await readFile(abs));
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Reads one collection's files. Problems with one file are issues; a symlink or too many files stop the read. */
async function readCollection(root: string, kind: string, out: ContentFile[], errors: Issue[]): Promise<void> {
  const names = (await readdir(join(root, kind))).filter((name) => name.endsWith('.md') && !name.startsWith('.') && !name.endsWith('.remote.md')).sort();
  if (names.length > MAX_FILES) throw new ContentError(`${kind}/ has more than ${MAX_FILES} files`);
  for (const name of names) {
    const path = `${kind}/${name}`;
    const abs = join(root, kind, name);
    const kindOfFile = await kindAt(abs);
    if (kindOfFile === 'link') throw new ContentError(`${path} is a symlink, which pb does not follow`);
    if (kindOfFile !== 'file') continue;
    if (!NAME.test(name)) {
      errors.push({ path, code: 'bad-name', message: 'rename it: lowercase letters, digits and hyphens, at most 63, then .md' });
    } else if ((await lstat(abs)).size > MAX_FILE_BYTES) {
      errors.push({ path, code: 'too-large', message: `the file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB` });
    } else {
      try {
        out.push({ path, text: decoder.decode(await readFile(abs)) });
      } catch {
        errors.push({ path, code: 'not-utf8', message: 'the file is not UTF-8 text' });
      }
    }
  }
}

/** Reads the folder's content files, sorted by path. Anything else at its top level is ignored, with a warning. */
export async function readContentFolder(root: string): Promise<Issues & { files: ContentFile[] }> {
  await requireFolder(root, root);
  const out: Issues & { files: ContentFile[] } = { files: [], errors: [], warnings: [] };
  for (const name of (await readdir(root)).sort()) {
    if (name.startsWith('.')) continue;
    if (!(CONTENT_KINDS as readonly string[]).includes(name)) {
      out.warnings.push({ path: name, code: 'ignored', message: 'only posts/ and projects/ are read' });
      continue;
    }
    await requireFolder(join(root, name), `${name}/`);
    await readCollection(root, name, out.files, out.errors);
  }
  return out;
}

/** The native path of a content file the CLI may write or remove. */
function contentPath(root: string, path: string): string {
  const abs = toNative(root, path);
  if (!isStatePath(path) || !isInside(root, abs)) throw new ContentError(`Refusing to write ${path}: not a content file`);
  return abs;
}

/** Writes a content file (its folder too, if it is missing). */
export async function writeContentFile(root: string, path: string, text: string): Promise<void> {
  const abs = contentPath(root, path);
  await requireFolder(dirname(abs), `${path.split('/')[0]}/`, true);
  await writeFileAtomic(abs, text, root, path);
}

/** Removes a content file, if it is a plain file. */
export async function removeContentFile(root: string, path: string): Promise<void> {
  const abs = contentPath(root, path);
  if ((await kindAt(abs)) === 'file') await rm(abs);
}

/** A content file to write (`text`) or remove (no `text`), and what it held when it was read: null for nothing. */
export interface FileChange {
  path: string;
  text?: string;
  was: string | null;
}

/** Whether the content file at `path` still holds `was` (null: there is none). */
async function holds(root: string, path: string, was: string | null): Promise<boolean> {
  const abs = contentPath(root, path);
  const kind = await kindAt(abs);
  if (kind === null || was === null) return kind === null && was === null;
  if (kind !== 'file' || (await lstat(abs)).size > MAX_FILE_BYTES) return false;
  try {
    return decoder.decode(await readFile(abs)) === was;
  } catch {
    return false;
  }
}

/**
 * Writes and removes content files, once each still holds what was read: an edit saved since then is never lost.
 * Refuses, before any change, when one does not.
 */
export async function settleFiles(root: string, changes: readonly FileChange[]): Promise<void> {
  const changed: string[] = [];
  for (const { path, was } of changes) if (!(await holds(root, path, was))) changed.push(path);
  if (changed.length > 0) throw new ContentError(`${changed.join(', ')} changed while pb was running. Nothing was written: run it again.`);
  for (const { path, text } of changes) await (text === undefined ? removeContentFile(root, path) : writeContentFile(root, path, text));
}
