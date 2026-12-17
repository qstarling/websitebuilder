/**
 * `pb-host backup`: copies a store to a new folder with the same layout, while the host runs, with no lock. Stored
 * files never change once written, and records are replaced whole, so each site is copied as: each finished deploy's
 * files followed by its record, then its site.json. A file that vanished meanwhile was pruned with its deploy: the
 * record is read again, and the deploy is left out when it is gone too. Unfinished deploys are left out; their uploads
 * would not continue against a restored store. The backup gets its name only once complete.
 */

import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeployId, isSha256, isSiteName } from './names.js';
import { HostStore } from './store.js';

export interface BackupResult {
  sites: number;
  deploys: number;
  blobs: number;
}

const readText = (path: string): Promise<string | undefined> =>
  readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });

/** The hash of each file a finished deploy's record lists, or undefined for an unfinished deploy. */
function readyBlobs(text: string, label: string): string[] | undefined {
  let record: { status?: unknown; files?: Record<string, { sha256?: unknown }> };
  try {
    record = JSON.parse(text) as typeof record;
  } catch {
    throw new Error(`${label}: the record does not parse (pb-host check says more)`);
  }
  if (record.status !== 'ready') return undefined;
  return [...new Set(Object.values(record.files ?? {}).map((file) => file.sha256))].filter(isSha256);
}

/** The names in a site's deploys folder: none when there is no such folder, as in a site that never deployed. */
const listDeploys = (dir: string): Promise<string[]> =>
  readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });

export async function backupStore(root: string, dest: string, warn: (line: string) => void): Promise<BackupResult> {
  const store = await HostStore.openExisting(root);
  // dest is made empty at once, so it must not exist yet; the copy goes to dest.partial beside it and takes dest's
  // place only once complete. A backup that did not finish leaves an empty dest, which pb-host check refuses.
  await mkdir(dest);
  const out = `${resolve(dest)}.partial`;
  await mkdir(out);
  const result: BackupResult = { sites: 0, deploys: 0, blobs: 0 };
  const copied = new Set<string>();

  /** Copies a stored file, reporting false when it is gone. */
  const copyBlob = async (sha256: string): Promise<boolean> => {
    if (copied.has(sha256)) return true;
    await mkdir(join(out, 'blobs', sha256.slice(0, 2)), { recursive: true });
    try {
      await copyFile(store.blobPath(sha256), join(out, 'blobs', sha256.slice(0, 2), sha256), constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    copied.add(sha256);
    result.blobs += 1;
    return true;
  };

  /** Copies a finished deploy: its files, then its record. Reports whether it was copied. */
  const copyDeploy = async (site: string, id: string): Promise<boolean> => {
    const path = join(store.root, 'sites', site, 'deploys', `${id}.json`);
    const text = await readText(path);
    if (text === undefined) return false;
    const blobs = readyBlobs(text, `deploy ${site}/${id}`);
    if (blobs === undefined) {
      warn(`left out deploy ${site}/${id}: it is not finished`);
      return false;
    }
    for (const sha256 of blobs) {
      if (await copyBlob(sha256)) continue;
      // Pruned with its deploy meanwhile, unless the record is still there.
      if ((await readText(path)) === undefined) return false;
      throw new Error(`deploy ${site}/${id} is finished, but its file ${sha256} is missing (pb-host check says more)`);
    }
    await writeFile(join(out, 'sites', site, 'deploys', `${id}.json`), text);
    result.deploys += 1;
    return true;
  };

  await mkdir(join(out, 'blobs'));
  await mkdir(join(out, 'sites'));
  for (const site of (await readdir(join(store.root, 'sites'))).filter(isSiteName).sort()) {
    await mkdir(join(out, 'sites', site, 'deploys'), { recursive: true });
    result.sites += 1;
    const copiedDeploys = new Set<string>();
    for (const name of (await listDeploys(join(store.root, 'sites', site, 'deploys'))).sort()) {
      const id = /^(.*)\.json$/.exec(name)?.[1];
      if (isDeployId(id) && (await copyDeploy(site, id))) copiedDeploys.add(id);
    }
    // site.json last, with the deploy it makes live: production may have moved since the deploys were listed, and
    // the host prunes only deploys that are not production now, so a production deploy that is gone by the time it
    // is copied means production moved again: site.json is read again until the deploy it names is copied.
    for (let attempt = 1; ; attempt += 1) {
      const siteJson = await readText(join(store.root, 'sites', site, 'site.json'));
      if (siteJson === undefined) break;
      const production = (JSON.parse(siteJson) as { production?: unknown }).production;
      if (!isDeployId(production) || copiedDeploys.has(production) || (await copyDeploy(site, production))) {
        await writeFile(join(out, 'sites', site, 'site.json'), siteJson);
        break;
      }
      const now = await readText(join(store.root, 'sites', site, 'site.json'));
      if (now === siteJson || attempt >= 10) {
        throw new Error(`site ${site}: its production deploy ${production} could not be copied (pb-host check says more)`);
      }
    }
  }
  await rmdir(dest);
  await rename(out, dest);
  return result;
}
