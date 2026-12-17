/**
 * @fileoverview How files become a document, and how two changed documents meet.
 *
 * `applyFiles` matches each file to an item of the base document: by its `id`, else by its route, else it is a new
 * item. An item whose file is gone is deleted only when the state file says it was written to this folder, and only
 * with `delete`. Unchanged items, and unchanged fields of changed ones, keep the base document's values, so importing
 * what was exported gives back the same document.
 *
 * `threeWay` merges, field by field, the changes two sides made to a common base; a field both changed differently
 * is a conflict, and the merged document keeps the second side's value for it.
 */

import {
  CONTENT_DEFAULTS,
  CONTENT_KINDS,
  createUniqueId,
  getContent,
  isPublished,
  publishedTime,
  routeKey,
  type ContentItem,
  type ContentKind,
  type SiteDocument,
} from '@portfolio-blog/document';
import type { Located } from './check.js';
import { changedFields, sameField, ITEM_FIELDS, type FileFields, type FileItem, type Issue, type Issues, type ItemField } from './codec.js';
import { NOUN, itemKey, kindOf } from './layout.js';

/** What happens to an item: Added, Modified, Renamed (a new route) or Deleted. */
export type ChangeStatus = 'A' | 'M' | 'R' | 'D';

export interface Change {
  status: ChangeStatus;
  kind: ContentKind;
  /** The item's id; a new item's is the one it was given. */
  id: string;
  /** Its file, POSIX: for a deletion, where the file was. */
  path: string;
  fields: ItemField[];
  /** The item's route; a deleted item's last one. */
  route: string;
  /** A renamed item's old route. */
  from?: string;
  /** The item's publication date, null for a draft (not for a deletion). */
  published?: string | null;
  /** Its publication date is after now. */
  scheduled?: true;
  /** The id is a new one, given by this import. */
  newId?: true;
  /** A deletion that waits for `--delete`: the item stays. */
  needsDelete?: true;
}

/** Which file an item was written to, and the file's SHA-256 then: `.pb/state.json`'s `items`, by `<kind>/<id>`. */
export type TrackedItems = Readonly<Record<string, { path: string; sha256: string }>>;

export interface Applied extends Issues {
  doc: SiteDocument;
  changes: Change[];
  /** Every item that has a file, and the file. */
  located: Located[];
  /** The ids given to new items, by the path of their file, to be written into it. */
  assigned: Map<string, string>;
}

/** `item` with `fields` taken from `from`; a field `from` leaves out is removed. */
export function withFields(item: ContentItem, from: Partial<ContentItem>, fields: readonly ItemField[]): ContentItem {
  const out: Record<string, unknown> = { ...item };
  for (const field of fields) {
    if (from[field] === undefined) delete out[field];
    else out[field] = from[field];
  }
  return out as unknown as ContentItem;
}

/** A change to `item`, whose file is `path`; `from` is a renamed item's old route. */
export function changeOf(status: ChangeStatus, kind: ContentKind, item: ContentItem, path: string, fields: ItemField[], now: number, from?: string): Change {
  const time = publishedTime(item);
  return {
    status, kind, id: item.id, path, fields, route: item.route,
    ...(from === undefined ? {} : { from }),
    published: time === null ? null : item.publishedAt!,
    ...(time !== null && time > now ? { scheduled: true as const } : {}),
  };
}

/** A new item, in the order the editor writes one, with its defaults (`addContentItem`'s). */
function newItem(id: string, fields: FileFields): ContentItem {
  const { title, route, excerpt = null, tags = [], publishedAt = null, body, coverImage } = fields;
  return { id, title, route, excerpt, tags, publishedAt, body, ...(coverImage === undefined ? {} : { coverImage }) } as ContentItem;
}

/** Pairs each file of a collection with its item: by id, then by route; or a new id. */
function matchFiles(kind: ContentKind, items: readonly ContentItem[], files: readonly FileItem[], errors: Issue[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byRoute = new Map(items.map((item) => [routeKey(item.route), item]));
  /** The file that claimed each id. */
  const claimed = new Map<string, string>();
  const matches: { file: FileItem; id: string; base?: ContentItem; assigned?: true }[] = [];
  const idless: FileItem[] = [];
  for (const file of files) {
    const { id } = file.item;
    const line = file.lines.id;
    const where = { path: file.path, ...(line === undefined ? {} : { line }) };
    if (id === undefined || id === null) idless.push(file);
    else if (typeof id !== 'string' || id === '') errors.push({ ...where, code: 'invalid-item', message: 'id: must be a non-empty string' });
    else if (claimed.has(id)) {
      errors.push({ ...where, code: 'duplicate-id', message: `${claimed.get(id)} has the id "${id}" too: remove "id:" from the copy to make it a new ${NOUN[kind]}` });
    } else {
      claimed.set(id, file.path);
      matches.push({ file, id, ...(byId.has(id) ? { base: byId.get(id)! } : {}) });
    }
  }
  for (const file of idless) {
    const base = typeof file.item.route === 'string' ? byRoute.get(routeKey(file.item.route)) : undefined;
    if (base && claimed.has(base.id)) {
      errors.push({
        path: file.path, ...(file.lines.route === undefined ? {} : { line: file.lines.route }), code: 'claimed-item',
        message: `its route is the ${NOUN[kind]} "${base.id}", which ${claimed.get(base.id)} already is: give it a route of its own`,
      });
      continue;
    }
    const id = base?.id ?? createUniqueId(CONTENT_DEFAULTS[kind].idPrefix, (candidate) => byId.has(candidate) || claimed.has(candidate));
    claimed.set(id, file.path);
    matches.push({ file, id, ...(base ? { base } : { assigned: true as const }) });
  }
  // In the files' order, which ids do not change: new items are added in the same order once their files have ids.
  return matches.sort((a, b) => (a.file.path < b.file.path ? -1 : 1));
}

/**
 * The base document with the files applied. `tracked` is the state file's items (or none): only those can be
 * deleted. `now` decides which items are scheduled and which routes are live.
 */
export function applyFiles(
  base: SiteDocument,
  files: readonly FileItem[],
  tracked: TrackedItems,
  options: { delete?: boolean; now?: number } = {},
): Applied {
  const now = options.now ?? Date.now();
  const content = getContent(base);
  const out: Applied = { doc: base, changes: [], located: [], assigned: new Map(), errors: [], warnings: [] };
  const lists = {} as Record<ContentKind, ContentItem[]>;
  let changed = false;
  for (const kind of CONTENT_KINDS) {
    const ofKind = files.filter((file) => kindOf(file.path) === kind).sort((a, b) => (a.path < b.path ? -1 : 1));
    const matches = matchFiles(kind, content[kind], ofKind, out.errors);
    const merged = new Map<string, ContentItem>();
    const added: ContentItem[] = [];
    for (const { file, id, base: was, assigned } of matches) {
      out.located.push({ kind, id, path: file.path, lines: file.lines });
      if (assigned) out.assigned.set(file.path, id);
      const fields = was ? changedFields(was, { ...file.item, id }) : ITEM_FIELDS.filter((field) => file.item[field] !== undefined);
      const item = was ? (fields.length === 0 ? was : withFields(was, file.item, fields)) : newItem(id, file.item);
      if (was) merged.set(id, item);
      else added.push(item);
      if (was && fields.length === 0) continue;
      const renamed = was !== undefined && fields.includes('route');
      const change = changeOf(!was ? 'A' : renamed ? 'R' : 'M', kind, item, file.path, fields, now, renamed ? was.route : undefined);
      out.changes.push(assigned ? { ...change, newId: true } : change);
      if (renamed && isPublished(was, now)) {
        out.warnings.push({ path: file.path, code: 'route-changed', message: `the old address ${was.route} will stop working` });
      }
    }
    const kept: ContentItem[] = [];
    const gone: Change[] = [];
    for (const item of content[kind]) {
      const tracking = merged.has(item.id) ? undefined : tracked[itemKey(kind, item.id)];
      if (!tracking) {
        kept.push(merged.get(item.id) ?? item);
        continue;
      }
      gone.push({ status: 'D', kind, id: item.id, path: tracking.path, fields: [], route: item.route, ...(options.delete ? {} : { needsDelete: true as const }) });
      if (!options.delete) kept.push(item);
    }
    out.changes.push(...gone);
    const waiting = gone.filter((change) => change.needsDelete).length;
    if (waiting > 0) {
      const [noun, has, it] = waiting === 1 ? [NOUN[kind], 'has', 'it'] : [kind, 'have', 'them'];
      out.warnings.push({ path: kind, code: 'no-file', message: `${waiting} ${noun} ${has} no file; pass --delete to remove ${it}` });
    }
    lists[kind] = [...kept, ...added];
    changed ||= out.changes.some((change) => change.kind === kind && !change.needsDelete);
  }
  if (changed) out.doc = { ...base, content: { ...content, ...lists } };
  out.changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/** A field both sides changed, differently; or an item one side deleted and the other changed (`deleted` says which). */
export interface Conflict {
  kind: ContentKind;
  id: string;
  fields: ItemField[];
  deleted?: 'ours' | 'theirs';
}

const byId = (doc: SiteDocument, kind: ContentKind) => new Map(getContent(doc)[kind].map((item) => [item.id, item]));

/** Merges ours' and theirs' changes to one item, field by field; theirs wins a conflict. */
function mergeItem(base: ContentItem, ours: ContentItem, theirs: ContentItem): { item: ContentItem; fields: ItemField[] } {
  const taken = ITEM_FIELDS.filter((field) => !sameField(base, ours, field) && sameField(base, theirs, field));
  const fields = ITEM_FIELDS.filter((field) => !sameField(base, ours, field) && !sameField(base, theirs, field) && !sameField(ours, theirs, field));
  return { item: taken.length === 0 ? theirs : withFields(theirs, ours, taken), fields };
}

/**
 * Merges the content changes `ours` and `theirs` each made to `base`: everything else is theirs. Items keep theirs'
 * order, and ours' new items follow. In a conflict theirs' side is kept, and the conflict is listed.
 */
export function threeWay(base: SiteDocument, ours: SiteDocument, theirs: SiteDocument): { doc: SiteDocument; conflicts: Conflict[] } {
  const conflicts: Conflict[] = [];
  const lists = {} as Record<ContentKind, ContentItem[]>;
  let changed = false;
  for (const kind of CONTENT_KINDS) {
    const b = byId(base, kind);
    const o = byId(ours, kind);
    const theirsItems = getContent(theirs)[kind];
    const theirIds = new Set(theirsItems.map((item) => item.id));
    const list: ContentItem[] = [];
    for (const item of theirsItems) {
      const was = b.get(item.id);
      const mine = o.get(item.id);
      if (!mine) {
        // Deleted here: gone, unless they changed it.
        const fields = was ? changedFields(was, item) : [];
        if (was && fields.length === 0) changed = true;
        else {
          if (was) conflicts.push({ kind, id: item.id, fields, deleted: 'ours' });
          list.push(item);
        }
        continue;
      }
      const merged = was ? mergeItem(was, mine, item) : { item, fields: changedFields(mine, item) };
      if (merged.fields.length > 0) conflicts.push({ kind, id: item.id, fields: merged.fields });
      changed ||= merged.item !== item;
      list.push(merged.item);
    }
    for (const mine of getContent(ours)[kind]) {
      if (theirIds.has(mine.id)) continue;
      const was = b.get(mine.id);
      if (!was) {
        list.push(mine);
        changed = true;
      } else {
        const fields = changedFields(was, mine);
        if (fields.length > 0) conflicts.push({ kind, id: mine.id, fields, deleted: 'theirs' });
      }
    }
    lists[kind] = list;
  }
  return { doc: changed ? { ...theirs, content: { ...getContent(theirs), ...lists } } : theirs, conflicts };
}
