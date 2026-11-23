import { strToU8, zipSync } from 'fflate';
import type { SiteFile } from './types.js';

export interface ZipOptions {
  /**
   * Put every file inside this folder, so unzipping does not scatter files across the current directory. Leading,
   * trailing and repeated slashes are ignored; nested folders like `site/v2` are fine. Anything that could make an
   * unzip tool write outside the folder (`..`, `.`, backslashes, drive letters, control characters) is rejected.
   */
  folder?: string;
}

/** Turns `folder` into a safe `name/` prefix, or throws if it is not a plain relative folder name. */
function zipFolderPrefix(folder: string | undefined): string {
  if (folder === undefined) return '';
  const segments = folder.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) {
    if (folder === '') return '';
    throw new Error(`Invalid zip folder ${JSON.stringify(folder)}: it has no name, only slashes.`);
  }
  for (const segment of segments) {
    // eslint-disable-next-line no-control-regex
    if (segment === '.' || segment === '..' || /[\\:\u0000-\u001f\u007f]/.test(segment)) {
      throw new Error(
        `Invalid zip folder ${JSON.stringify(folder)}: use plain folder names, without ".", "..", "\\", ":" or control characters.`,
      );
    }
  }
  return `${segments.join('/')}/`;
}

/**
 * Packs the site into a zip. Output is reproducible: every entry gets the same fixed timestamp,
 * so publishing an unchanged document gives byte-identical archives.
 */
export function createZip(files: readonly SiteFile[], options: ZipOptions = {}): Uint8Array {
  const folder = zipFolderPrefix(options.folder);
  const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
  for (const file of files) {
    // Bundled images are already compressed; storing them as they are is as small and much faster.
    entries[`${folder}${file.path}`] = typeof file.content === 'string' ? strToU8(file.content) : [file.content, { level: 0 }];
  }
  // fflate reads the date's *local* fields, so build it from local fields to get the same bytes in every time zone.
  return zipSync(entries, { level: 6, mtime: new Date(2000, 0, 1, 0, 0, 0) });
}
