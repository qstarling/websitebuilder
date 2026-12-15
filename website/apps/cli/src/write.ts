import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SiteFile } from '@portfolio-blog/publisher';

/** Lists what the last publish wrote, so the next one can remove files that are no longer produced. */
export const MANIFEST = '.pb-publish.json';

export interface WriteSummary {
  written: number;
  removed: number;
}

/** True only for a relative path that stays inside `root` once resolved. */
export function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

/**
 * True if `abs` is inside `root` after following symlinks in its folders. The file itself may be a symlink: removing
 * it removes the link, not its target. This stops a manifest entry like `link/file` from reaching through a symlinked
 * folder to delete something outside the output folder.
 */
async function isReallyInside(root: string, abs: string): Promise<boolean> {
  try {
    const realRoot = await realpath(root);
    const realParent = await realpath(dirname(abs));
    return realParent === realRoot || isInside(realRoot, realParent);
  } catch {
    return false;
  }
}

/** The nearest folder at or above `dir` that already exists. */
async function nearestExisting(dir: string): Promise<string> {
  let current = dir;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Throws unless writing `abs` stays inside `root` on disk. The folders it would be written into (the ones that exist
 * so far) must resolve inside the output folder after following symlinks, and the file itself must not be a symlink,
 * since writing to a link writes to whatever it points at. This is the write-side twin of `isReallyInside`.
 */
export async function assertSafeWrite(root: string, abs: string, label: string): Promise<void> {
  const realRoot = await realpath(root);
  const existing = await nearestExisting(dirname(abs));
  let realExisting: string;
  try {
    realExisting = await realpath(existing);
  } catch {
    throw new Error(`Refusing to write through a broken symlink: ${label}`);
  }
  if (realExisting !== realRoot && !isInside(realRoot, realExisting)) {
    throw new Error(`Refusing to write through a symlink that leads outside the output folder: ${label}`);
  }
  let isLink = false;
  try {
    isLink = (await lstat(abs)).isSymbolicLink();
  } catch {
    // Does not exist yet: nothing to follow.
  }
  if (isLink) throw new Error(`Refusing to write to a symlink: ${label}`);
}

/**
 * Writes `content` to `abs` at once: to a new file beside it, then renamed over it, so a reader never sees half of
 * it. Like every write here, refused if the folder leads outside `root` (by default the file's own folder) through a
 * symlink, or if `abs` is a symlink.
 */
export async function writeFileAtomic(abs: string, content: string | Uint8Array, root = dirname(abs), label = abs): Promise<void> {
  await assertSafeWrite(root, abs, label);
  const temp = join(dirname(abs), `.${basename(abs)}.${randomBytes(6).toString('hex')}.tmp`);
  // The new file keeps the permissions of the one it replaces, so a private document stays private.
  const mode = await stat(abs).then((stats) => stats.mode & 0o777, () => undefined);
  try {
    await writeFile(temp, content, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    await rename(temp, abs);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Reads the manifest; anything unexpected (missing, corrupt, wrong shape) means "no previous publish". */
async function readManifest(outDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(outDir, MANIFEST), 'utf8'));
    const files = (parsed as { files?: unknown } | null)?.files;
    return Array.isArray(files) ? files.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** Removes `dir` and its parents up to (not including) `root`, as long as they are empty. */
async function pruneEmptyDirs(root: string, dir: string): Promise<void> {
  let current = dir;
  while (isInside(root, current)) {
    try {
      if ((await readdir(current)).length > 0) return;
      await rmdir(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

/**
 * Writes the published files under `outDir` and nothing outside it.
 *
 * Files that an earlier publish wrote (per the manifest) but this one did not produce are removed, so renamed or
 * deleted pages do not linger. Only files named in the manifest are ever removed, and only if they resolve inside
 * `outDir`, so a hand-edited manifest cannot make the CLI delete anything else.
 *
 * Every write is checked the same way: nothing is written if any target (or the manifest) would land outside `outDir`
 * by following a symlink, so a planted `link -> /elsewhere` cannot redirect a publish.
 */
export async function writeSite(outDir: string, files: readonly SiteFile[]): Promise<WriteSummary> {
  const root = resolve(outDir);
  const targets = files.map((file) => ({ file, abs: resolve(root, file.path) }));
  for (const { file, abs } of targets) {
    if (!isInside(root, abs)) throw new Error(`Refusing to write outside the output folder: ${file.path}`);
  }

  await mkdir(root, { recursive: true });
  const manifestPath = join(root, MANIFEST);
  // Check everything before writing anything, so an unsafe path leaves the folder untouched.
  for (const { file, abs } of targets) await assertSafeWrite(root, abs, file.path);
  await assertSafeWrite(root, manifestPath, MANIFEST);
  for (const { file, abs } of targets) {
    await mkdir(dirname(abs), { recursive: true });
    // Re-check now that the folders exist, in case one was swapped for a symlink in between.
    await assertSafeWrite(root, abs, file.path);
    await (typeof file.content === 'string' ? writeFile(abs, file.content, 'utf8') : writeFile(abs, file.content));
  }

  const current = new Set(files.map((file) => file.path));
  let removed = 0;
  for (const previous of await readManifest(root)) {
    if (current.has(previous)) continue;
    const abs = resolve(root, previous);
    if (!isInside(root, abs) || previous === MANIFEST || !(await isReallyInside(root, abs))) continue;
    try {
      if ((await lstat(abs)).isDirectory()) continue;
      await rm(abs, { force: true });
      removed += 1;
      await pruneEmptyDirs(root, dirname(abs));
    } catch {
      // Could not remove it (permissions, it is a directory): leave it rather than fail the publish.
    }
  }

  await assertSafeWrite(root, manifestPath, MANIFEST);
  await writeFile(manifestPath, `${JSON.stringify({ files: [...current].sort() }, null, 2)}\n`, 'utf8');
  return { written: files.length, removed };
}
