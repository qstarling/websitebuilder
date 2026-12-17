/**
 * `pb-host check`: reads a store, or a backup of one, and reports what is wrong with it, changing nothing. Problems
 * make the store unsound (a record that does not parse, a finished deploy whose file is missing, production pointing
 * at a deploy that cannot be served); warnings and notes do not.
 */

import { createHash } from 'node:crypto';
import { createReadStream, type Dirent } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeployId, isSha256, isSiteName, sitePathProblem } from './names.js';
import { HostStore, isRecord } from './store.js';

export interface CheckReport {
  sites: number;
  deploys: number;
  blobs: number;
  problems: string[];
  warnings: string[];
  notes: string[];
}

/** How old a temporary file must be before it is reported: a younger one may be a write in progress. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/** A folder's entries, sorted, so a report is stable. */
const list = async (dir: string): Promise<Dirent[]> =>
  (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function checkStore(root: string, options: { verify?: boolean; now?: number } = {}): Promise<CheckReport> {
  const store = await HostStore.openExisting(root);
  const now = options.now ?? Date.now();
  const report: CheckReport = { sites: 0, deploys: 0, blobs: 0, problems: [], warnings: [], notes: [] };
  const referenced = new Set<string>();
  // Each blob's size, or null when it is missing; and whether its bytes matched its name, once read.
  const blobs = new Map<string, number | null>();
  const verified = new Map<string, boolean>();

  const temp = async (dir: string, entry: Dirent) => {
    const path = join(dir, entry.name);
    if (now - (await stat(path)).mtimeMs > STALE_TEMP_MS) {
      report.warnings.push(`${path.slice(store.root.length + 1)} is a temporary file left by a write that did not finish; it can be deleted`);
    }
  };
  const blobSize = async (sha256: string) => {
    if (!blobs.has(sha256)) blobs.set(sha256, await stat(store.blobPath(sha256)).then((s) => (s.isFile() ? s.size : null), () => null));
    return blobs.get(sha256)!;
  };

  /** Checks one deploy record, returning its status, or undefined when it is not a deploy. */
  const checkDeploy = async (site: string, id: string, label: string): Promise<string | undefined> => {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(join(store.root, 'sites', site, 'deploys', `${id}.json`), 'utf8'));
    } catch (error) {
      report.problems.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (!isRecord(data) || data.id !== id || data.site !== site || !isRecord(data.files) || (data.status !== 'pending' && data.status !== 'ready')) {
      report.problems.push(`${label} is not a deploy of ${site} named ${id}`);
      return undefined;
    }
    for (const [path, file] of Object.entries(data.files)) {
      const problem = sitePathProblem(path);
      if (problem !== null || !isRecord(file) || !isSha256(file.sha256) || typeof file.size !== 'number') {
        report.problems.push(`${label}: ${JSON.stringify(path)} is not a file entry${problem === null ? '' : `: ${problem}`}`);
        continue;
      }
      referenced.add(file.sha256);
      // A pending deploy is still being uploaded; only a finished one must have every file.
      if (data.status !== 'ready') continue;
      const size = await blobSize(file.sha256);
      if (size === null) {
        report.problems.push(`${label}: ${path}: the file ${file.sha256} is missing`);
      } else if (size !== file.size) {
        report.problems.push(`${label}: ${path}: the file ${file.sha256} is ${size} bytes, not ${file.size}`);
      } else if (options.verify) {
        if (!verified.has(file.sha256)) verified.set(file.sha256, (await sha256Of(store.blobPath(file.sha256))) === file.sha256);
        if (!verified.get(file.sha256)) report.problems.push(`${label}: ${path}: the file ${file.sha256} does not match its SHA-256`);
      }
    }
    return data.status;
  };

  for (const { name: site } of await list(join(store.root, 'sites'))) {
    if (!isSiteName(site)) {
      report.notes.push(`sites/${site} is not a site`);
      continue;
    }
    report.sites += 1;
    const dir = join(store.root, 'sites', site, 'deploys');
    const statuses = new Map<string, string>();
    let entries: Dirent[] = [];
    try {
      entries = await list(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        report.problems.push(`sites/${site}/deploys cannot be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const entry of entries) {
      const id = /^(.*)\.json$/.exec(entry.name)?.[1];
      if (entry.name.includes('.tmp-')) {
        await temp(dir, entry);
      } else if (id === undefined || !isDeployId(id)) {
        report.problems.push(`sites/${site}/deploys/${entry.name} is not named <deploy id>.json`);
      } else {
        report.deploys += 1;
        const status = await checkDeploy(site, id, `deploy ${site}/${id}`);
        if (status !== undefined) statuses.set(id, status);
      }
    }
    for (const entry of await list(join(store.root, 'sites', site))) {
      if (entry.name.includes('.tmp-')) await temp(join(store.root, 'sites', site), entry);
    }
    let record: unknown;
    try {
      record = JSON.parse(await readFile(join(store.root, 'sites', site, 'site.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      report.problems.push(`site ${site}: site.json: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const production = isRecord(record) ? record.production : undefined;
    if (production !== null && !isDeployId(production)) {
      report.problems.push(`site ${site}: site.json has no production deploy id (or null)`);
    } else if (production !== null && statuses.get(production) !== 'ready') {
      report.problems.push(`site ${site}: production is ${production}, which is ${statuses.has(production) ? 'not finished' : 'missing'}`);
    }
    const history = isRecord(record) ? record.history : undefined;
    if (!Array.isArray(history) || !history.every((entry) => isRecord(entry) && isDeployId(entry.deploy) && !Number.isNaN(Date.parse(String(entry.at))))) {
      report.problems.push(`site ${site}: site.json's history is not a list of { deploy, at }`);
    }
  }

  let unreferenced = 0;
  for (const prefix of await list(join(store.root, 'blobs'))) {
    if (!prefix.isDirectory()) {
      report.notes.push(`blobs/${prefix.name} is not a folder of stored files`);
      continue;
    }
    const dir = join(store.root, 'blobs', prefix.name);
    for (const entry of await list(dir)) {
      if (entry.name.includes('.tmp-')) await temp(dir, entry);
      else if (!isSha256(entry.name) || !entry.name.startsWith(prefix.name)) report.notes.push(`blobs/${prefix.name}/${entry.name} is not a stored file`);
      else if (referenced.has(entry.name)) report.blobs += 1;
      else unreferenced += 1;
    }
  }
  if (unreferenced > 0) report.notes.push(`${unreferenced} stored files belong to no deploy; the host deletes them when it next prunes`);
  return report;
}
