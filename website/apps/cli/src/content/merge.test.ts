import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTENT_KINDS, createEmptyDocument, getContent, migrateDocument, type ContentItem, type SiteDocument } from '@portfolio-blog/document';
import { fileToItem, itemToFile, type FileItem } from './codec.js';
import { fileNameFor } from './layout.js';
import { applyFiles, itemKey, threeWay, type TrackedItems } from './merge.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');

const post = (id: string, fields: Partial<ContentItem> = {}): ContentItem => ({
  id, route: `/blog/${id}`, title: id.toUpperCase(), excerpt: null, tags: [], publishedAt: '2026-01-01T00:00:00Z', body: `About ${id}.`, ...fields,
});

const site = (posts: ContentItem[], projects: ContentItem[] = []): SiteDocument => ({
  ...createEmptyDocument(), content: { posts, projects, postsListing: { route: '/blog', title: 'Blog' } },
});

/** What export writes for `doc`: each item's file, and the state that tracks them. */
function exported(doc: SiteDocument): { files: FileItem[]; tracked: TrackedItems } {
  const files: FileItem[] = [];
  const tracked: Record<string, { path: string; sha256: string }> = {};
  const taken = new Set<string>();
  for (const kind of CONTENT_KINDS) {
    for (const item of getContent(doc)[kind]) {
      const path = fileNameFor(kind, item, taken);
      taken.add(path);
      tracked[itemKey(kind, item.id)] = { path, sha256: '0'.repeat(64) };
      files.push(fileToItem(itemToFile(item), path).file!);
    }
  }
  return { files, tracked };
}

const DATE = 'publishedAt: 2026-01-01T00:00:00Z';

/** A file for a post, as a person might write it. */
const file = (path: string, front: string, body = 'Body.'): FileItem => fileToItem(`---\n${front}\n---\n\n${body}\n`, path).file!;

describe('applyFiles: round trip (R1)', () => {
  const corpus = fileURLToPath(new URL('../../../../testdata/documents', import.meta.url));
  const documents = (readdirSync(corpus, { recursive: true }) as string[]).filter((name) => name.endsWith('.json'));

  /** Items of every shape: CRLF, blank lines around the body, absent fields, covers, odd characters. */
  function generated(seed: number): ContentItem[] {
    const pick = <T,>(values: readonly T[], n: number) => values[(seed * 7 + n * 13) % values.length]!;
    return Array.from({ length: 6 }, (_, n) => {
      const item: ContentItem = {
        id: `gen-${seed}-${n}`, route: `/gen/${seed}/${n}`, title: pick(['Plain', 'Quote "q" \\ #x', ': colon', 'Ünïcödé 😀', '', 'null'], n),
        body: pick(['', 'a\r\nb', '\n\nlead and trail\n\n', '---\nnot front matter\n---', 'x\u2028y\u0085', '\ttab\n  indent'], n + 1),
      };
      if (n % 2) item.excerpt = pick([null, 'An excerpt', ''], n);
      if (n % 3) item.tags = pick([[], ['a', 'B c'], ['yes', 'no', '~']], n);
      if (n % 4) item.publishedAt = pick([null, '2026-11-02 10:30:00.5z', '1990-12-31T15:59:60-08:00'], n);
      if (n === 5) item.coverImage = { alt: 'Fern', url: 'https://e.com/a.jpg', decorative: false };
      return item;
    });
  }

  it.each(documents)('gives back %s byte for byte', (name) => {
    const doc = migrateDocument(JSON.parse(readFileSync(join(corpus, name), 'utf8')));
    if (!doc) return;
    const content = getContent(doc);
    for (const withExtra of [doc, { ...doc, content: { ...content, posts: [...content.posts, ...generated(name.length)] } }]) {
      const { files, tracked } = exported(withExtra);
      const result = applyFiles(withExtra, files, tracked, { now: NOW });
      expect(result.errors).toEqual([]);
      expect(result.changes).toEqual([]);
      expect(result.doc).toBe(withExtra);
      expect(JSON.stringify(result.doc)).toBe(JSON.stringify(withExtra));
    }
  });
});

describe('applyFiles', () => {
  const base = site([post('a'), post('b', { tags: ['x'] }), post('c')], [post('chair', { route: '/work/chair' })]);

  it('matches by id, then by route, and gives files with neither a new id', () => {
    const result = applyFiles(base, [
      file('posts/renamed-file.md', `id: a\ntitle: A2\nroute: /blog/a\n${DATE}`),
      file('posts/b.md', `title: B\nroute: /BLOG/b/\ntags: [x]\n${DATE}`),
      file('posts/new.md', 'title: New\nroute: /blog/new\npublishedAt: "2027-01-01T00:00:00+01:00"', '\n\nHello\n\n'),
      file('posts/given.md', 'id: given\ntitle: Given\nroute: /blog/given'),
      file('projects/chair.md', `id: chair\ntitle: CHAIR\nroute: /work/chair\n${DATE}`, 'About chair.'),
    ], {}, { now: NOW });
    expect(result.errors).toEqual([]);
    const posts = getContent(result.doc).posts;
    const newId = result.assigned.get('posts/new.md')!;
    expect(newId).toMatch(/^post-[a-z0-9]{6}$/);
    expect(posts.map((item) => item.id)).toEqual(['a', 'b', 'c', 'given', newId]);
    expect(posts[0]).toEqual({ ...post('a'), title: 'A2', body: 'Body.' });
    // Matched by its route, whatever its case and slashes; then the new spelling is a change.
    expect(posts[1]).toEqual({ ...post('b', { tags: ['x'] }), route: '/BLOG/b/', body: 'Body.' });
    expect(posts[4]).toEqual({ id: newId, title: 'New', route: '/blog/new', excerpt: null, tags: [], publishedAt: '2027-01-01T00:00:00+01:00', body: 'Hello' });
    expect(getContent(result.doc).projects[0]).toBe(getContent(base).projects[0]);
    expect(result.changes.map(({ status, id, path, fields, scheduled, newId: isNew }) => [status, id, path, fields.join(), scheduled, isNew])).toEqual([
      ['R', 'b', 'posts/b.md', 'route,body', undefined, undefined],
      ['A', 'given', 'posts/given.md', 'id,title,route,body', undefined, undefined],
      ['A', newId, 'posts/new.md', 'title,route,publishedAt,body', true, true],
      ['M', 'a', 'posts/renamed-file.md', 'title,body', undefined, undefined],
    ]);
    expect(result.located.map((entry) => `${entry.kind}/${entry.id}=${entry.path}`).sort()).toEqual([
      'posts/a=posts/renamed-file.md', 'posts/b=posts/b.md', 'posts/given=posts/given.md', `posts/${newId}=posts/new.md`, 'projects/chair=projects/chair.md',
    ]);
    // Nothing was tracked, so nothing is deleted, and c stays; b's address is spelled anew.
    expect(result.warnings.map((issue) => issue.code)).toEqual(['route-changed']);
  });

  it('refuses two files that claim one item', () => {
    const result = applyFiles(base, [
      file('posts/a.md', 'id: a\ntitle: A\nroute: /blog/a'),
      file('posts/a-copy.md', 'id: a\ntitle: A\nroute: /blog/a'),
      file('posts/b-copy.md', 'title: B\nroute: /blog/b'),
      file('posts/b.md', 'id: b\ntitle: B\nroute: /blog/b'),
      file('posts/bad-id.md', 'id: ""\ntitle: B\nroute: /blog/x'),
    ], {});
    expect(result.errors.map((issue) => `${issue.path}:${issue.line} ${issue.code} ${issue.message}`)).toEqual([
      'posts/a.md:2 duplicate-id posts/a-copy.md has the id "a" too: remove "id:" from the copy to make it a new post',
      'posts/bad-id.md:2 invalid-item id: must be a non-empty string',
      'posts/b-copy.md:3 claimed-item its route is the post "b", which posts/b.md already is: give it a route of its own',
    ]);
  });

  it('deletes an item whose file is gone only with delete, and only if this folder had it', () => {
    const { files, tracked } = exported(base);
    const without = files.filter((entry) => !['posts/a.md', 'posts/b.md'].includes(entry.path));
    const untracked = { ...tracked };
    delete untracked[itemKey('posts', 'b')];
    const kept = applyFiles(base, without, untracked);
    expect(kept.doc).toBe(base);
    expect(kept.changes).toEqual([{ status: 'D', kind: 'posts', id: 'a', path: 'posts/a.md', fields: [], route: '/blog/a', needsDelete: true }]);
    expect(kept.warnings).toEqual([{ path: 'posts', code: 'no-file', message: '1 post has no file; pass --delete to remove it' }]);
    const deleted = applyFiles(base, without, tracked, { delete: true });
    expect(getContent(deleted.doc).posts.map((item) => item.id)).toEqual(['c']);
    expect(deleted.changes.map((change) => [change.status, change.id, change.needsDelete])).toEqual([['D', 'a', undefined], ['D', 'b', undefined]]);
    expect(applyFiles(base, without, tracked).warnings[0]!.message).toBe('2 posts have no file; pass --delete to remove them');
  });

  it('renames a route, and warns that a published one stops working', () => {
    const doc = site([post('a'), post('d', { publishedAt: null })]);
    const result = applyFiles(doc, [
      file('posts/a.md', `id: a\ntitle: A\nroute: /blog/new-a\n${DATE}`, 'About a.'),
      file('posts/d.md', 'id: d\ntitle: D\nroute: /blog/new-d\npublishedAt: null', 'About d.'),
    ], {});
    expect(result.changes.map(({ status, from, route, fields, published }) => [status, from, route, fields.join(), published])).toEqual([
      ['R', '/blog/a', '/blog/new-a', 'route', '2026-01-01T00:00:00Z'],
      ['R', '/blog/d', '/blog/new-d', 'route', null],
    ]);
    expect(result.warnings).toEqual([{ path: 'posts/a.md', code: 'route-changed', message: 'the old address /blog/a will stop working' }]);
  });

  it('removes a field the file leaves out', () => {
    const doc = site([post('a', { excerpt: 'Short', tags: ['t'] })]);
    const result = applyFiles(doc, [file('posts/a.md', 'id: a\ntitle: A\nroute: /blog/a', 'About a.')], {});
    expect(getContent(result.doc).posts[0]).toEqual({ id: 'a', route: '/blog/a', title: 'A', body: 'About a.' });
  });

  it('adds a collection to a document that had no content', () => {
    const doc = createEmptyDocument();
    const result = applyFiles(doc, [file('projects/x.md', 'id: x\ntitle: X\nroute: /x')], {});
    expect(result.doc.content).toEqual({ posts: [], projects: [expect.objectContaining({ id: 'x' })] });
  });
});

describe('threeWay', () => {
  const base = site([post('a'), post('b'), post('c'), post('d')]);
  const edit = (doc: SiteDocument, id: string, fields: Partial<ContentItem> | null): SiteDocument => {
    const posts = getContent(doc).posts.flatMap((item) => (item.id !== id ? [item] : fields ? [{ ...item, ...fields }] : []));
    return { ...doc, content: { ...getContent(doc), posts } };
  };

  it('takes each side’s changes to different fields and items', () => {
    const ours = edit(edit(base, 'a', { title: 'Ours' }), 'b', null);
    const theirs = { ...edit(base, 'a', { body: 'Theirs.' }), site: { title: 'Their site' } } as SiteDocument;
    const { doc, conflicts } = threeWay(base, ours, theirs);
    expect(conflicts).toEqual([]);
    expect(doc.site).toEqual({ title: 'Their site' });
    expect(getContent(doc).posts.map((item) => [item.id, item.title, item.body])).toEqual([
      ['a', 'Ours', 'Theirs.'], ['c', 'C', 'About c.'], ['d', 'D', 'About d.'],
    ]);
  });

  it('keeps theirs and lists a field both changed differently, but not one both changed alike', () => {
    const ours = edit(edit(base, 'a', { title: 'Ours', body: 'Same.' }), 'b', { tags: ['x'] });
    const theirs = edit(edit(base, 'a', { title: 'Theirs', body: 'Same.\r\n' }), 'b', { tags: ['y'] });
    const { doc, conflicts } = threeWay(base, ours, theirs);
    expect(conflicts).toEqual([{ kind: 'posts', id: 'a', fields: ['title'] }, { kind: 'posts', id: 'b', fields: ['tags'] }]);
    expect(getContent(doc).posts[0]).toMatchObject({ title: 'Theirs', body: 'Same.\r\n' });
  });

  it('lists an item one side deleted and the other changed, and keeps theirs', () => {
    const ours = edit(edit(base, 'a', { title: 'Edited' }), 'b', null);
    const theirs = edit(edit(base, 'a', null), 'b', { title: 'Edited too' });
    const { doc, conflicts } = threeWay(base, ours, theirs);
    expect(conflicts).toEqual([
      { kind: 'posts', id: 'b', fields: ['title'], deleted: 'ours' },
      { kind: 'posts', id: 'a', fields: ['title'], deleted: 'theirs' },
    ]);
    expect(getContent(doc).posts.map((item) => item.id)).toEqual(['b', 'c', 'd']);
  });

  it('adds both sides’ new items, and lists one both added differently', () => {
    const ours = site([...getContent(base).posts, post('mine'), post('both', { title: 'Ours' })]);
    const theirs = site([...getContent(base).posts, post('both', { title: 'Theirs' }), post('yours')]);
    const { doc, conflicts } = threeWay(base, ours, theirs);
    expect(conflicts).toEqual([{ kind: 'posts', id: 'both', fields: ['title'] }]);
    expect(getContent(doc).posts.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'both', 'yours', 'mine']);
  });

  it('gives theirs back as it is when ours changed nothing', () => {
    const theirs = edit(base, 'c', { title: 'New' });
    expect(threeWay(base, base, theirs).doc).toBe(theirs);
  });
});
