/**
 * @fileoverview A post or project as a Markdown file, and back: `---`, the front matter, `---`, an empty line, the
 * body and one final newline. Export writes every file the same way, so writing what was read gives the same bytes.
 *
 * Fields are compared in a canonical form, so that what only looks different on disk is no change: the body's CRLF
 * line ends and its leading and trailing blank lines do not count, a missing `excerpt` or `publishedAt` is `null`,
 * and missing `tags` are `[]`. When a field is equal in that form, the document's own value is kept byte for byte.
 */

import { isRecord, type ContentImage, type ContentItem } from '@portfolio-blog/document';
import { FrontMatterError, emitFrontMatter, parseFrontMatter, type Fields } from './frontmatter.js';

/** The front matter's keys, in the order export writes them: the schema's own names. */
const FIELDS = ['id', 'title', 'route', 'publishedAt', 'excerpt', 'tags', 'coverImage'] as const;
const COVER_FIELDS = ['assetId', 'url', 'alt', 'decorative'] as const;

/** Every field of an item, front matter and body. */
export type ItemField = (typeof FIELDS)[number] | 'body';
export const ITEM_FIELDS: readonly ItemField[] = [...FIELDS, 'body'];

/** A problem with a file or an item: `path` is the file (or `<kind>/<id>` for an item with none), `line` 1-based. */
export interface Issue {
  path: string;
  line?: number;
  code: string;
  message: string;
}

export interface Issues {
  errors: Issue[];
  warnings: Issue[];
}

/** An item as a file has it: no `id` when the file is for a new item. */
export type FileFields = Partial<ContentItem> & Pick<ContentItem, 'body'>;

export interface FileItem {
  /** The file's path, POSIX, relative to the content folder: `posts/hello.md`. */
  path: string;
  item: FileFields;
  /** The line of each front matter key, for messages. */
  lines: Record<string, number>;
}

/** A time and an offset at the end of a date-time, which RFC 3339 requires and a bare date or local time lacks. */
const ZONED = /\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** Text as read from a file, made comparable: no BOM, and CRLF line ends as LF (a lone CR stays). */
export const normalizeText = (text: string): string => text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n');

/** A body without CRLF line ends, or blank lines at its start and end. */
export function canonicalBody(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const blank = (line: string | undefined) => line !== undefined && /^[ \t]*$/.test(line);
  let start = 0;
  let end = lines.length;
  while (start < end && blank(lines[start])) start += 1;
  while (end > start && blank(lines[end - 1])) end -= 1;
  return lines.slice(start, end).join('\n');
}

/** A cover's keys in the order export writes them; any others (which the schema check refuses) after them. */
const orderedCover = (cover: ContentImage): Record<string, unknown> => {
  const keys = Object.keys(cover);
  const order = [...COVER_FIELDS.filter((key) => keys.includes(key)), ...keys.filter((key) => !(COVER_FIELDS as readonly string[]).includes(key)).sort()];
  return Object.fromEntries(order.map((key) => [key, (cover as Record<string, unknown>)[key]]));
};

/** A field of an item in canonical form. */
function canonicalField(item: Partial<ContentItem>, field: ItemField): unknown {
  switch (field) {
    case 'body':
      return canonicalBody(item.body ?? '');
    case 'excerpt':
    case 'publishedAt':
      return item[field] ?? null;
    case 'tags':
      return item.tags ?? [];
    case 'coverImage':
      // A file's cover may be anything; the schema check refuses what is not a map.
      return isRecord(item.coverImage) ? orderedCover(item.coverImage) : item.coverImage;
    default:
      return item[field];
  }
}

/** Whether a field is the same in both items, canonically. */
export const sameField = (a: Partial<ContentItem>, b: Partial<ContentItem>, field: ItemField): boolean =>
  JSON.stringify(canonicalField(a, field)) === JSON.stringify(canonicalField(b, field));

/** The fields that differ between two items, canonically. */
export const changedFields = (a: Partial<ContentItem>, b: Partial<ContentItem>): ItemField[] =>
  ITEM_FIELDS.filter((field) => !sameField(a, b, field));

/** The file of an item. */
export function itemToFile(item: ContentItem): string {
  const fields: Fields = {
    id: item.id,
    title: item.title,
    route: item.route,
    publishedAt: item.publishedAt ?? null,
    excerpt: item.excerpt ?? null,
    tags: item.tags ?? [],
  };
  if (item.coverImage) fields.coverImage = orderedCover(item.coverImage) as Record<string, string | boolean>;
  const body = canonicalBody(item.body);
  return `---\n${emitFrontMatter(fields)}---\n${body === '' ? '' : `\n${body}\n`}`;
}

/**
 * Reads a file's item. Its types are not checked here (the schema check does that, with the key's line); unknown keys
 * are an error, or a warning that drops them with `ignoreUnknown`, and a date without a time or an offset is an error.
 * `file` is null when the front matter cannot be read.
 */
export function fileToItem(text: string, path: string, options: { ignoreUnknown?: boolean } = {}): Issues & { file: FileItem | null } {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const normalized = normalizeText(text);
  let parsed;
  try {
    parsed = parseFrontMatter(normalized);
  } catch (error) {
    if (!(error instanceof FrontMatterError)) throw error;
    return { file: null, errors: [{ path, line: error.line, code: 'front-matter', message: error.message }], warnings };
  }
  const { fields, keyLines } = parsed;
  const item: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if ((FIELDS as readonly string[]).includes(key)) item[key] = value;
    else if (options.ignoreUnknown) warnings.push({ path, line: keyLines[key]!, code: 'unknown-key', message: `"${key}" is not a field of a post or project; it is dropped` });
    else {
      errors.push({
        path, line: keyLines[key]!, code: 'unknown-key',
        message: `"${key}" is not a field of a post or project (${FIELDS.join(', ')}); pass --ignore-unknown to drop it`,
      });
    }
  }
  if (typeof item.publishedAt === 'string' && !ZONED.test(item.publishedAt)) {
    errors.push({
      path, line: keyLines.publishedAt!, code: 'bad-date',
      message: `publishedAt "${item.publishedAt}" needs a date, a time and an offset: write 2026-01-05T09:00:00+01:00`,
    });
  }
  item.body = canonicalBody(normalized.slice(parsed.bodyStart));
  return { file: { path, item: item as FileFields, lines: keyLines }, errors, warnings };
}
