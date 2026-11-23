import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { AssetLoader } from '@portfolio-blog/publisher';

/** Largest single asset copied, so a mistaken reference (a disk image, say) cannot fill the output folder. */
export const MAX_ASSET_BYTES = 100 * 1024 * 1024;

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/**
 * Reads assets from `baseDir`, the folder the document's asset URLs are relative to.
 *
 * The URLs come from the document, so they are treated as hostile: an asset must be a regular file that is inside
 * `baseDir` once symlinks are followed. Without that, `../../.ssh/id_rsa` in a document would be published.
 */
export function fileAssetLoader(baseDir: string): AssetLoader {
  const root = resolve(baseDir);
  let realRoot: Promise<string> | undefined;
  return async (asset) => {
    const abs = resolve(root, asset.source);
    if (!within(root, abs)) throw new Error(`it is outside the asset folder ${root}`);
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      throw new Error(`${abs} does not exist`);
    }
    realRoot ??= realpath(root);
    if (!within(await realRoot, real)) throw new Error(`it is outside the asset folder ${root}`);
    const info = await stat(real);
    if (!info.isFile()) throw new Error(`${abs} is not a file`);
    if (info.size > MAX_ASSET_BYTES) throw new Error(`${abs} is larger than ${MAX_ASSET_BYTES / 1024 / 1024} MB`);
    return new Uint8Array(await readFile(real));
  };
}
