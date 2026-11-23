import { strToU8, zipSync } from 'fflate';
import type { PublishedFile } from './types.js';

export interface ZipOptions {
  /** Put every file inside this folder, so unzipping does not scatter files across the current directory. */
  folder?: string;
}

/**
 * Packs the site into a zip. Output is reproducible: every entry gets the same fixed timestamp,
 * so publishing an unchanged document gives byte-identical archives.
 */
export function createZip(files: readonly PublishedFile[], options: ZipOptions = {}): Uint8Array {
  const folder = options.folder ? `${options.folder.replace(/^\/+|\/+$/g, '')}/` : '';
  const entries: Record<string, Uint8Array> = {};
  for (const file of files) entries[`${folder}${file.path}`] = typeof file.content === 'string' ? strToU8(file.content) : file.content;
  // fflate reads the date's *local* fields, so build it from local fields to get the same bytes in every time zone.
  return zipSync(entries, { level: 6, mtime: new Date(2000, 0, 1, 0, 0, 0) });
}
