/**
 * @fileoverview Where each item's file goes: `<kind>/<name>.md`, the name from the last segment of its route. Names
 * are ASCII `[a-z0-9-]`, at most 63 characters and never a Windows device name, so they mean the same on every file
 * system; paths are POSIX inside the CLI and in `.pb/state.json`, and native only where a file is opened.
 */

import path from 'node:path';
import { CONTENT_KINDS, slugify, type ContentItem, type ContentKind } from '@portfolio-blog/document';

const MAX_NAME = 63;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A path `.pb/state.json` may name: a file this CLI could have written, so a hostile state file reaches nothing else. */
const STATE_PATH = /^(?:posts|projects)\/[a-z0-9-]{1,63}(?:\.remote)?\.md$/;

export const isStatePath = (value: unknown): value is string => typeof value === 'string' && STATE_PATH.test(value);

/** An item's key, `<kind>/<id>`: in `.pb/state.json`, and wherever items of both collections are listed together. */
export const itemKey = (kind: ContentKind, id: string): string => `${kind}/${id}`;

/** One item of each collection, in messages. */
export const NOUN: Record<ContentKind, string> = { posts: 'post', projects: 'project' };

/** The collection of a content path (`posts/x.md`), if it is in one. */
export const kindOf = (posix: string): ContentKind | undefined => CONTENT_KINDS.find((kind) => posix.startsWith(`${kind}/`));

/**
 * A new file's path for `item`, which none of `taken` (lowercased paths) has: `-2`, `-3`... are added on a collision.
 * The caller adds the result to `taken`.
 */
export function fileNameFor(kind: ContentKind, item: Pick<ContentItem, 'id' | 'route'>, taken: ReadonlySet<string>): string {
  const segment = item.route.split('/').filter(Boolean).pop() ?? '';
  let base = slugify(segment, '') || slugify(item.id, 'item');
  if (RESERVED.test(base)) base = `${base}-item`;
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const candidate = `${kind}/${base.slice(0, MAX_NAME - suffix.length).replace(/-$/, '')}${suffix}.md`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** A POSIX content path as a native one under `root`. */
export const toNative = (root: string, posix: string, api: path.PlatformPath = path): string => api.join(root, ...posix.split('/'));

/** A native path relative to the content folder as a POSIX one. */
export const toPosix = (native: string, api: path.PlatformPath = path): string => native.split(api.sep).join('/');
