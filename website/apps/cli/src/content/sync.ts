/**
 * @fileoverview `pb pull` and `pb push`: a folder of Markdown files synced with a project's configuration on an
 * account server (pb-api), as `pb content` syncs one with a document file.
 *
 * Pull fetches the configuration's head and merges it, item by item and field by field, with what changed in the
 * files since the last pull (`.pb/base.json`). A field changed on both sides keeps the file's value, and the server's
 * version of the item is written beside the file as `<name>.remote.md`: push refuses until that is deleted. Push
 * applies the files to the last pulled revision and sends the result as the next one, if the configuration is still
 * at that revision; if not, it says who moved it. New files get their ids before the push is sent, so a retry sends
 * the same document, and pb-api replays the first answer.
 *
 * The token goes only to the account server pb login signed in to, never to one a folder's state names.
 */

import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CONTENT_KINDS, getContent, type ContentItem, type ContentKind, type SiteDocument } from '@portfolio-blog/document';
import { readCredentials } from '../credentials.js';
import { HeadMovedError, PROJECT_ID, createPlatform, normalizeApiUrl, type Platform, type PlatformFetch } from '../platform.js';
import type { Io } from '../run.js';
import { ITEM_FIELDS, changedFields, itemToFile, type Issues } from './codec.js';
import {
  applyFolder, checkChanged, conflictIssue, formatLike, itemsOf, parseDocument, planRewrite, printReport, readFileItems, requireReadable, writing,
  type ReadFiles,
} from './commands.js';
import { ContentError, kindAt, readContentFolder, requireFolder, settleFiles, type FileChange } from './files.js';
import { fileNameFor, itemKey } from './layout.js';
import { applyFiles, changeOf, threeWay, withFields, type Change, type TrackedItems } from './merge.js';
import { shown, summarize } from './report.js';
import { MAX_DOCUMENT_BYTES, newFolderId, readState, requireStorable, sha256, writeState, type ContentState, type Source } from './state.js';

type Env = Record<string, string | undefined>;
type ApiSource = Extract<Source, { kind: 'api' }>;

export interface SyncDeps {
  fetch?: PlatformFetch;
}

export interface PullOptions {
  dir: string;
  /** The project, by id or name: needed for the first pull, which the folder then remembers. */
  project?: string;
  configuration?: string;
  /** First pull: write beside files the folder already has. */
  force?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export interface PushOptions {
  dir: string;
  message?: string;
  /** Delete the items whose files were deleted. */
  delete?: boolean;
  ignoreUnknown?: boolean;
  dryRun?: boolean;
  json?: boolean;
  /** The time that decides which items are scheduled, in ms (now by default). */
  now?: number;
}

/** Where the server's version of a file in conflict is written. */
const remoteOf = (path: string): string => path.replace(/\.md$/, '.remote.md');

type SyncState = { state: ContentState & { source: ApiSource }; base: Uint8Array };

/** A folder's state, which must be pull's; null for a folder never pulled to. */
async function readSyncState(root: string, dir: string): Promise<SyncState | null> {
  const previous = await readState(root);
  if (previous && previous.state.source.kind !== 'api') {
    throw new ContentError(`${dir} was exported from ${shown(previous.state.source.document)}: use pb content import, or pull into another folder.`);
  }
  return previous as SyncState | null;
}

/** Refuses while the server's version of a file in conflict is still beside it: any `.remote.md`, recorded or not. */
async function requireResolved(root: string): Promise<void> {
  const open: string[] = [];
  for (const kind of CONTENT_KINDS) {
    if ((await kindAt(join(root, kind))) !== 'folder') continue;
    open.push(...(await readdir(join(root, kind))).filter((name) => name.endsWith('.remote.md')).sort().map((name) => `${kind}/${name}`));
  }
  if (open.length > 0) {
    throw new ContentError(
      `Resolve the conflicts first: ${open.map((path) => `${shown(path.replace(/\.remote\.md$/, '.md'))} (the server's version is ${shown(path)})`).join(', ')}. ` +
        'Keep what you want in each file, then delete its .remote.md.',
    );
  }
}

/**
 * The signed-in account server, its client and the token; refused, before any request, if it is not `api`. The
 * command to sign in names no address: `api` comes from the folder, which is not to be pasted into a shell.
 */
async function account(env: Env, deps: SyncDeps, api?: string) {
  const credentials = await readCredentials(env);
  const signIn = 'pb login --api <account server>';
  const there = api === undefined ? '' : ` This folder's account server is ${shown(api)}.`;
  if (credentials === null) throw new ContentError(`Not signed in. Run ${signIn}.${there}`);
  const apiUrl = normalizeApiUrl(credentials.apiUrl) ?? credentials.apiUrl;
  if (api !== undefined && api !== apiUrl) throw new ContentError(`this folder belongs to another account server; sign in there: ${signIn}.${there}`);
  return { apiUrl, token: credentials.token, platform: createPlatform(apiUrl, deps.fetch) };
}

/** A project's id: the project the token reaches with that id, else the one of that name, else `project` if it is an id. */
async function findProject(platform: Platform, token: string, project: string): Promise<string> {
  const projects = (await platform.listProjects(token)).filter((found) => PROJECT_ID.test(found.id));
  if (projects.some((found) => found.id === project)) return project;
  const ids = projects.filter((found) => found.name === project).map((found) => found.id);
  if (ids.length === 1) return ids[0]!;
  if (ids.length === 0 && PROJECT_ID.test(project)) return project;
  throw new ContentError(
    ids.length === 0 ? `No project named ${shown(project)} that your token reaches.` : `${ids.length} projects are named ${shown(project)}: pass one's id (${ids.join(', ')}).`,
  );
}

/** What a pull does to the folder. */
interface PullPlan extends Issues {
  changes: Change[];
  files: FileChange[];
  items: Record<string, TrackedItems[string]>;
  /** The files in conflict, each with its `.remote.md`. */
  conflicts: string[];
}

/**
 * Plans a pull: the files applied to `base` (what they were made from) and merged with `remote`. A file is written
 * only when its merged item differs from it; one whose item the server deleted is removed, unless it changed here.
 * `strangers` are files the folder has that pb did not write: new files are named around them.
 */
function planPull(base: SiteDocument, read: ReadFiles, tracked: TrackedItems, remote: SiteDocument, configuration: string, strangers: readonly string[]): PullPlan {
  const now = Date.now();
  const applied = applyFiles(base, read.items, tracked, { delete: true, now });
  const plan: PullPlan = { changes: [], files: [], items: {}, conflicts: [], errors: [...read.issues.errors, ...applied.errors], warnings: [...read.issues.warnings] };
  if (plan.errors.length > 0) return plan;
  const { doc: merged, conflicts } = threeWay(base, applied.doc, remote);
  const texts = new Map(read.files.map((file) => [file.path, file.text]));
  const onDisk = new Map(read.items.map((file) => [file.path, file.item]));
  const located = new Map(applied.located.map((entry) => [itemKey(entry.kind, entry.id), entry.path]));
  const [ours, theirs, mergedItems] = [itemsOf(applied.doc), itemsOf(remote), itemsOf(merged)];
  const taken = new Set([...texts.keys(), ...strangers, ...Object.values(tracked).map((entry) => entry.path)].map((path) => path.toLowerCase()));
  const track = (key: string, path: string, text: string) => (plan.items[key] = { path, sha256: sha256(text) });
  /** Rewrites a file if `item` differs from it. */
  const sync = (kind: ContentKind, item: ContentItem, path: string) => {
    const was = onDisk.get(path)!;
    const fields = changedFields(was, item);
    if (fields.length > 0) {
      const text = itemToFile(item);
      plan.files.push({ path, text, was: texts.get(path)! });
      texts.set(path, text);
      const renamed = fields.includes('route');
      plan.changes.push(changeOf(renamed ? 'R' : 'M', kind, item, path, fields, now, renamed ? was.route : undefined));
    }
    track(itemKey(kind, item.id), path, texts.get(path)!);
  };

  const conflicted = new Set<string>();
  for (const conflict of conflicts) {
    const key = itemKey(conflict.kind, conflict.id);
    const path = located.get(key) ?? tracked[key]!.path;
    conflicted.add(key);
    plan.warnings.push(conflictIssue(conflict, path, configuration));
    // Deleted there and changed here: the file stays, and push adds the item back unless the file is deleted.
    if (conflict.deleted === 'theirs') track(key, path, texts.get(path)!);
    else {
      plan.files.push({ path: remoteOf(path), text: itemToFile(theirs.get(key)!), was: null });
      plan.conflicts.push(path);
      // Deleted here: still tracked, so that push --delete deletes it once the .remote.md is gone.
      if (conflict.deleted === 'ours') plan.items[key] = tracked[key]!;
      // Changed on both sides: the file keeps its values of the fields in conflict, and takes the server's others.
      else sync(conflict.kind, withFields(mergedItems.get(key)!, ours.get(key)!, conflict.fields), path);
    }
  }
  for (const kind of CONTENT_KINDS) {
    for (const item of getContent(merged)[kind]) {
      const key = itemKey(kind, item.id);
      const path = located.get(key);
      if (conflicted.has(key)) continue;
      if (path !== undefined) {
        sync(kind, item, path);
        continue;
      }
      const added = fileNameFor(kind, item, taken);
      taken.add(added.toLowerCase());
      plan.files.push({ path: added, text: itemToFile(item), was: null });
      track(key, added, itemToFile(item));
      plan.changes.push(changeOf('A', kind, item, added, ITEM_FIELDS.filter((field) => item[field] !== undefined), now));
    }
  }
  for (const { kind, id, path } of applied.located) {
    const key = itemKey(kind, id);
    if (plan.items[key] || conflicted.has(key)) continue;
    plan.files.push({ path, was: texts.get(path)! });
    plan.changes.push({ status: 'D', kind, id, path, fields: [], route: ours.get(key)!.route });
  }
  // Deleted here, and still on the server: tracked until push --delete deletes them.
  const used = new Set(Object.values(plan.items).map((entry) => entry.path));
  for (const [key, entry] of Object.entries(tracked)) if (!plan.items[key] && theirs.has(key) && !used.has(entry.path)) plan.items[key] = entry;
  plan.changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return plan;
}

export async function pull(options: PullOptions, io: Io, env: Env, deps: SyncDeps): Promise<number> {
  const root = resolve(options.dir);
  const previous = await readSyncState(root, options.dir);
  const source = previous?.state.source;
  await requireResolved(root);
  const { apiUrl, token, platform } = await account(env, deps, source?.api);
  const projectId = options.project === undefined ? source?.projectId : await findProject(platform, token, options.project);
  if (projectId === undefined) throw new ContentError(`Say which project to pull: pb pull --project <id|name> --dir ${options.dir}`);
  const configuration = options.configuration ?? source?.configuration ?? 'main';
  if (source && (projectId !== source.projectId || configuration !== source.configuration)) {
    throw new ContentError(`${options.dir} is synced with ${source.projectId}'s configuration ${shown(source.configuration)}: pull another one into another folder.`);
  }

  const remote = await platform.getConfigurationDocument(token, projectId, configuration, source?.revision, MAX_DOCUMENT_BYTES);
  if (remote === null) {
    printReport({ changes: [], errors: [], warnings: [] }, options, io, { revision: source!.revision })(`Already up to date (${source!.revision}).\n`);
    return 0;
  }
  const theirs = parseDocument(remote.bytes, `${shown(configuration)} (${remote.revision})`);
  let plan: PullPlan;
  let present: string[];
  if (previous) {
    const read = await readFileItems(root, false);
    present = read.files.map((file) => file.path);
    plan = planPull(parseDocument(previous.base, '.pb/base.json').doc, read, previous.state.items, theirs.doc, shown(configuration), []);
  } else {
    // The first pull writes every item, beside (with --force) whatever the folder holds.
    const folder = (await kindAt(root)) === null ? null : await readContentFolder(root);
    const strangers = [...(folder?.files ?? []), ...(folder?.errors ?? [])].map((file) => file.path);
    if (strangers.length > 0 && !options.force) {
      throw new ContentError(`${options.dir} has files pb pull did not write: ${strangers.map(shown).join(', ')}. Move them away, or pass --force to pull beside them.`);
    }
    present = strangers;
    const empty = { ...theirs.doc, content: { ...getContent(theirs.doc), posts: [], projects: [] } };
    plan = planPull(empty, { files: [], items: [], issues: { errors: [], warnings: [] } }, {}, theirs.doc, shown(configuration), strangers);
  }

  const notes = printReport(plan, options, io, { revision: remote.revision });
  if (plan.errors.length > 0) {
    io.stderr(`${plan.errors.length} error(s). Nothing was written.\n`);
    return 1;
  }
  const what = `${summarize(plan.changes)}${plan.conflicts.length > 0 ? `, ${plan.conflicts.length} in conflict` : ''}`;
  if (options.dryRun) {
    notes(`Would pull ${remote.revision} of ${shown(configuration)}: ${what}. Nothing was written.\n`);
    return 0;
  }
  requireReadable(present, plan.files);
  const state: ContentState = {
    version: 1,
    source: { kind: 'api', api: apiUrl, projectId, configuration, revision: remote.revision, folder: source?.folder ?? newFolderId() },
    baseSha256: sha256(remote.bytes),
    items: plan.items,
    conflicts: plan.conflicts,
  };
  await writing(options.dir, async () => {
    await requireFolder(root, options.dir, true);
    await settleFiles(root, plan.files);
    await writeState(root, state, remote.bytes, theirs.doc);
  });
  notes(`Pulled ${remote.revision} of ${shown(configuration)} into ${options.dir}: ${what}.\n`);
  if (plan.conflicts.length > 0) {
    notes('Compare each file in conflict with its .remote.md, keep what you want in the file, then delete the .remote.md and pb push.\n');
  }
  return 0;
}

export async function push(options: PushOptions, io: Io, env: Env, deps: SyncDeps): Promise<number> {
  const root = resolve(options.dir);
  const previous = await readSyncState(root, options.dir);
  if (previous === null) throw new ContentError(`${options.dir} was not pulled: run pb pull --project <id|name> --dir ${options.dir} first.`);
  const { source } = previous.state;
  await requireResolved(root);
  const { token, platform } = await account(env, deps, source.api);
  const base = parseDocument(previous.base, '.pb/base.json');
  const { read, applied, issues } = await applyFolder(root, base.doc, previous.state.items, options);
  checkChanged(applied.doc, applied, issues);
  const notes = printReport({ changes: applied.changes, ...issues }, options, io, { revision: source.revision });
  if (issues.errors.length > 0) {
    io.stderr(`${issues.errors.length} error(s). Nothing was pushed.\n`);
    return 1;
  }
  if (applied.doc === base.doc) {
    notes('Nothing to push.\n');
    return 0;
  }
  const configuration = shown(source.configuration);
  const summary = summarize(applied.changes);
  if (options.dryRun) {
    notes(`Would push ${summary} to ${configuration} (base ${source.revision}). Nothing was sent.\n`);
    return 0;
  }
  const document = formatLike(base.text, applied.doc);
  const bytes = new TextEncoder().encode(document);
  requireStorable(bytes, 'The document to push');
  // New files get their ids now: if the answer is lost, the retry sends the same document, with the same key.
  const rewrite = planRewrite(applied.doc, applied, read, previous.state.items);
  await writing(options.dir, () => settleFiles(root, rewrite.files));
  let revision: string;
  try {
    revision = await platform.pushRevision(token, source.projectId, source.configuration, {
      base: source.revision, document, message: options.message ?? `pb push: ${summary}`, folder: source.folder,
    });
  } catch (error) {
    if (!(error instanceof HeadMovedError)) throw error;
    const { author, id, createdAt } = error.head;
    throw new ContentError(
      `${configuration} moved since your last pull: ${shown(author)} pushed ${shown(id)} at ${shown(createdAt)}. Nothing was pushed.\n` +
        'Run pb pull to merge their changes, then pb push.',
    );
  }
  await writing(options.dir, () => writeState(root, { version: 1, source: { ...source, revision }, baseSha256: sha256(bytes), items: rewrite.items, conflicts: [] }, bytes, applied.doc));
  notes(`Pushed ${summary} to ${configuration} as ${revision}.\n`);
  return 0;
}
