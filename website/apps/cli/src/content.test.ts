import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument, type ContentItem, type SiteDocument } from '@portfolio-blog/document';
import { settleFiles } from './content/files.js';
import { run, writeFileAtomic } from './index.js';

const FIXTURES = fileURLToPath(new URL('./test/content/', import.meta.url));

let dir: string;
let docPath: string;
let folder: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-content-'));
  docPath = join(dir, 'doc.json');
  folder = join(dir, 'site');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const post = (id: string, fields: Partial<ContentItem> = {}): ContentItem => ({
  id, route: `/blog/${id}`, title: `Title ${id}`, excerpt: null, tags: [], publishedAt: '2026-01-01T00:00:00Z', body: `About ${id}.`, ...fields,
});

function makeDoc(posts: ContentItem[] = [post('hello'), post('second', { tags: ['news'] }), post('draft', { publishedAt: null })]): SiteDocument {
  return {
    ...createEmptyDocument(),
    pages: { home: { id: 'home', route: '/', title: 'Home' } } as SiteDocument['pages'],
    assets: { fern: { id: 'fern', type: 'image', url: 'https://assets.example.com/fern.jpg', width: 800, height: 600 } },
    content: { posts, projects: [post('chair', { route: '/work/chair' })], postsListing: { route: '/blog', title: 'Blog' } },
  };
}

async function writeDoc(doc: SiteDocument = makeDoc()): Promise<string> {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  await writeFile(docPath, text);
  return text;
}

async function pb(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) });
  return { code, out: out.join(''), err: err.join('') };
}

const exportDoc = (...extra: string[]) => pb('content', 'export', docPath, '--dir', folder, ...extra);
const importDoc = (...extra: string[]) => pb('content', 'import', docPath, '--dir', folder, ...extra);
const read = (path: string) => readFile(join(folder, path), 'utf8');
const readDoc = async (path = docPath) => JSON.parse(await readFile(path, 'utf8')) as SiteDocument;
const listing = async () => ((await readdir(folder, { recursive: true })) as string[]).sort();

describe('pb content export and import', () => {
  it('exports every item, and an import of the untouched files leaves the document byte for byte', async () => {
    const text = await writeDoc();
    const exported = await exportDoc();
    expect(exported).toMatchObject({ code: 0, out: 'Exported 3 post(s) and 1 project(s) to ' + folder + ' (4 file(s) written, 0 removed).\n' });
    expect(await listing()).toEqual([
      '.pb', '.pb/.gitignore', '.pb/assets.json', '.pb/base.json', '.pb/state.json', 'posts', 'posts/draft.md', 'posts/hello.md', 'posts/second.md',
      'projects', 'projects/chair.md',
    ]);
    expect(await read('posts/second.md')).toBe(
      '---\nid: "second"\ntitle: "Title second"\nroute: "/blog/second"\npublishedAt: "2026-01-01T00:00:00Z"\nexcerpt: null\ntags: ["news"]\n---\n\nAbout second.\n',
    );
    expect(await read('.pb/.gitignore')).toBe('*\n');
    expect(JSON.parse(await read('.pb/assets.json'))).toEqual({ fern: { type: 'image', url: 'https://assets.example.com/fern.jpg', width: 800, height: 600 } });
    expect(await read('.pb/base.json')).toBe(text);
    const state = JSON.parse(await read('.pb/state.json'));
    expect(state).toMatchObject({ version: 1, source: { kind: 'file', document: '../doc.json' }, conflicts: [] });
    expect(state.items['posts/hello']).toEqual({ path: 'posts/hello.md', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    expect(await importDoc()).toMatchObject({ code: 0, out: `Nothing to import: ${docPath} is up to date.\n`, err: '' });
    expect(await readFile(docPath, 'utf8')).toBe(text);
    expect((await exportDoc()).out).toContain('(0 file(s) written, 0 removed)');
  });

  it('imports edits, new files and deletions, and writes the new ids into their files', async () => {
    await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('Title hello', 'Hello again'));
    await writeFile(join(folder, 'posts/new-idea.md'), '---\ntitle: New idea\nroute: /blog/new-idea\n---\n\nSoon.\n');
    await rm(join(folder, 'posts/draft.md'));

    const first = await importDoc();
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/^D posts\/draft.md +draft +\(needs --delete\)\nM posts\/hello.md +hello +title\nA posts\/new-idea.md +\(new\) +\/blog\/new-idea {2}draft\n/);
    expect(first.out).toContain(`Imported 1 changed, 1 added into ${docPath}.`);
    expect(first.err).toBe('~ posts  warning no-file: 1 post has no file; pass --delete to remove it\n');
    const posts = (await readDoc()).content!.posts;
    expect(posts.map((item) => item.title)).toEqual(['Title hello', 'Title second', 'Title draft', 'New idea'].map((title, i) => (i === 0 ? 'Hello again' : title)));
    const newId = posts[3]!.id;
    expect(await read('posts/new-idea.md')).toBe(
      `---\nid: "${newId}"\ntitle: "New idea"\nroute: "/blog/new-idea"\npublishedAt: null\nexcerpt: null\ntags: []\n---\n\nSoon.\n`,
    );
    // The document keeps its indentation.
    expect(await readFile(docPath, 'utf8')).toMatch(/^\{\n {2}"schemaVersion"/);

    // Now the deletion, with --delete; the same files import to no change afterwards.
    const second = await importDoc('--delete');
    expect(second.out).toContain('D posts/draft.md  draft  deleted');
    expect((await readDoc()).content!.posts.map((item) => item.id)).toEqual(['hello', 'second', newId]);
    expect((await importDoc()).out).toContain('Nothing to import');
  });

  it('writes nothing on a dry run, prints JSON for scripts, and writes elsewhere with --out', async () => {
    const text = await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('About hello.', 'Changed.'));
    await writeFile(join(folder, 'posts/next.md'), '---\ntitle: Next\nroute: /blog/next\npublishedAt: 2099-01-01T09:00:00+01:00\n---\n');
    const state = await read('.pb/state.json');

    const dry = await importDoc('--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`Would import 1 changed, 1 added into ${docPath}. Nothing was written.`);
    expect(dry.out).toContain('/blog/next  scheduled 2099-01-01T09:00:00+01:00');
    const json = await importDoc('--dry-run', '--json');
    expect(JSON.parse(json.out)).toEqual({
      changes: [
        expect.objectContaining({ status: 'M', kind: 'posts', id: 'hello', path: 'posts/hello.md', fields: ['body'] }),
        expect.objectContaining({ status: 'A', path: 'posts/next.md', newId: true, scheduled: true }),
      ],
      warnings: [], errors: [], base: {},
    });
    expect(json.err).toContain('Nothing was written.');
    expect([await readFile(docPath, 'utf8'), await read('.pb/state.json'), (await read('posts/next.md')).includes('id:')]).toEqual([text, state, false]);

    const out = join(dir, 'out.json');
    expect((await importDoc('--out', out)).code).toBe(0);
    expect(await readFile(docPath, 'utf8')).toBe(text);
    expect((await readDoc(out)).content!.posts[0]!.body).toBe('Changed.');
    expect(JSON.parse(await read('.pb/state.json')).source).toEqual({ kind: 'file', document: '../out.json' });
  });

  it('merges the files with a document that changed since the export, and refuses a conflict', async () => {
    await writeDoc();
    await exportDoc();
    const doc = makeDoc([post('hello', { excerpt: 'Edited in the editor' }), post('second', { tags: ['news'], title: 'Editor title' }), post('draft', { publishedAt: null })]);
    await writeDoc(doc);
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('About hello.', 'Edited here.'));
    expect((await importDoc()).code).toBe(0);
    const merged = (await readDoc()).content!.posts;
    expect([merged[0]!.excerpt, merged[0]!.body, merged[1]!.title]).toEqual(['Edited in the editor', 'Edited here.', 'Editor title']);
    // The file the editor changed is written again, so the next import does not undo the editor's edit.
    expect(await read('posts/second.md')).toContain('title: "Editor title"');
    expect(await read('posts/hello.md')).toContain('excerpt: "Edited in the editor"');

    await writeDoc(makeDoc([post('hello', { title: 'Theirs' }), post('second'), post('draft', { publishedAt: null })]));
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('Title hello', 'Ours'));
    const conflict = await importDoc();
    expect(conflict.code).toBe(1);
    expect(conflict.err).toContain(`! posts/hello.md  error conflict: posts/hello title changed both here and in ${docPath}`);
    expect(conflict.err).toContain('Nothing was written.');
  });

  it('removes a file whose item the document deleted, when it was not changed here', async () => {
    await writeDoc();
    await exportDoc();
    await writeDoc(makeDoc([post('hello'), post('second', { tags: ['news'] })]));
    expect((await importDoc()).code).toBe(0);
    expect(await listing()).not.toContain('posts/draft.md');
  });

  it('reads CRLF, BOM and foreign files, and refuses a YAML bomb and missing images', async () => {
    await writeDoc();
    await mkdir(join(folder, 'posts'), { recursive: true });
    for (const name of ['crlf.md', 'bom.md', 'dashes.md']) await copyFile(join(FIXTURES, name), join(folder, 'posts', name));
    expect((await importDoc()).code).toBe(0);
    const posts = (await readDoc()).content!.posts;
    expect(posts.slice(3).map((item) => [item.route, item.body])).toEqual([
      ['/blog/bom', 'Text.'], ['/blog/windows', 'Line one.\nLine two.'], ['/blog/rules', 'Above\n\n---\n\nBelow'],
    ]);
    expect(await readFile(join(folder, 'posts/crlf.md'), 'utf8')).toMatch(/^---\nid: "post-[a-z0-9]{6}"\n/);

    await copyFile(join(FIXTURES, 'foreign.md'), join(folder, 'posts/foreign.md'));
    const strict = await importDoc();
    expect(strict.code).toBe(1);
    expect(strict.err).toContain('! posts/foreign.md:4  error unknown-key: "date" is not a field');
    const loose = await importDoc('--ignore-unknown');
    expect(loose.code).toBe(0);
    expect(loose.err).toContain('~ posts/foreign.md:6  warning unknown-key: "description"');
    expect((await readDoc()).content!.posts.at(-1)).toMatchObject({ title: 'From Hugo', tags: ['hugo', 'import'], publishedAt: null });

    await copyFile(join(FIXTURES, 'bomb.md'), join(folder, 'posts/bomb.md'));
    expect((await importDoc()).err).toContain('! posts/bomb.md:2  error front-matter: anchors (&) are not supported');
    await rm(join(folder, 'posts/bomb.md'));
    await copyFile(join(FIXTURES, 'assets.md'), join(folder, 'posts/assets.md'));
    const refused = await importDoc();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('! posts/assets.md  error missing-asset: the image asset:gone');
    expect(refused.err).toContain('! posts/assets.md  error local-image: the image "images/local.png" is not online');
  });

  it('refuses an export over files the folder does not know, or changed since, without --force', async () => {
    await writeDoc();
    await mkdir(join(folder, 'posts'), { recursive: true });
    await writeFile(join(folder, 'posts/hello.md'), 'mine');
    const refused = await exportDoc();
    expect(refused).toMatchObject({ code: 1, err: expect.stringContaining('has files it was not exported to: posts/hello.md') });
    expect((await exportDoc('--force')).code).toBe(0);
    expect(await read('posts/hello.md')).toBe('mine');
    expect(await read('posts/hello-2.md')).toContain('id: "hello"');

    await writeFile(join(folder, 'posts/hello-2.md'), 'edited');
    await writeDoc(makeDoc([post('hello', { title: 'New' })]));
    const edited = await exportDoc('--force');
    expect(edited.code).toBe(0);
    expect(await listing()).not.toContain('posts/second.md');
    await rm(join(folder, 'posts/hello.md'));
    await writeFile(join(folder, 'posts/hello-2.md'), 'edited again');
    await writeDoc(makeDoc([]));
    expect((await exportDoc()).err).toContain('These files changed since they were exported: posts/hello-2.md');
  });

  it('refuses symlinks, files it cannot read, and a state file it did not write', async () => {
    await writeDoc();
    await exportDoc();
    const elsewhere = join(dir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'x.md'), '---\ntitle: X\n---\n');

    await symlink(join(elsewhere, 'x.md'), join(folder, 'posts/link.md'));
    expect(await importDoc()).toMatchObject({ code: 1, err: 'error: posts/link.md is a symlink, which pb does not follow\n' });
    await rm(join(folder, 'posts/link.md'));
    await rm(join(folder, 'projects'), { recursive: true });
    await symlink(elsewhere, join(folder, 'projects'));
    expect((await importDoc()).err).toBe('error: projects/ is a symlink, which pb does not follow\n');
    await rm(join(folder, 'projects'));

    await writeFile(join(folder, 'posts/big.md'), `---\ntitle: Big\nroute: /blog/big\n---\n${'x'.repeat(1024 * 1024)}`);
    await writeFile(join(folder, 'posts/latin1.md'), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xe9, 0x0a]));
    await writeFile(join(folder, 'posts/Bad Name.md'), '---\n---\n');
    await writeFile(join(folder, 'posts/skipped.remote.md'), 'not read');
    const unreadable = await importDoc();
    expect(unreadable.code).toBe(1);
    expect(unreadable.err.split('\n').filter((line) => line.startsWith('!'))).toEqual([
      '! posts/Bad Name.md  error bad-name: rename it: lowercase letters, digits and hyphens, at most 63, then .md',
      '! posts/big.md  error too-large: the file is larger than 1 MiB',
      '! posts/latin1.md  error not-utf8: the file is not UTF-8 text',
    ]);
    for (const name of ['big.md', 'latin1.md', 'Bad Name.md']) await rm(join(folder, 'posts', name));

    // --out is written through a temporary file, never through a symlink.
    const target = join(elsewhere, 'target.json');
    await symlink(target, join(dir, 'out.json'));
    expect((await importDoc('--out', join(dir, 'out.json'))).err).toContain('Refusing to write to a symlink');
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    await expect(writeFileAtomic(join(dir, 'missing', 'x.json'), 'x')).rejects.toThrow();

    const state = JSON.parse(await read('.pb/state.json'));
    await writeFile(join(folder, '.pb/state.json'), '{ not json');
    expect((await importDoc()).err).toContain('.pb/state.json is not one pb wrote');
    state.items['posts/hello'].path = '../../etc/passwd';
    await writeFile(join(folder, '.pb/state.json'), JSON.stringify(state));
    expect((await importDoc()).err).toContain('.pb/state.json is not one pb wrote');
    const api = { kind: 'api', api: 'https://pb.example.com', projectId: 'prj_1', configuration: 'main', revision: 'rev_1', folder: '0'.repeat(32) };
    await writeFile(join(folder, '.pb/state.json'), JSON.stringify({ ...state, items: {}, source: api }));
    expect((await importDoc()).err).toContain('is synced with https://pb.example.com: use pb pull and pb push');
    expect((await exportDoc()).err).toContain('is synced with https://pb.example.com');
    await writeFile(join(folder, '.pb/base.json'), 'changed');
    expect((await importDoc()).err).toContain('.pb/base.json is not the document .pb/state.json names');
    await rm(join(folder, '.pb'), { recursive: true });
    await symlink(elsewhere, join(folder, '.pb'));
    expect((await importDoc()).err).toBe('error: .pb/ is a symlink, which pb does not follow\n');
    expect((await exportDoc()).err).toBe('error: .pb/ is a symlink, which pb does not follow\n');
  });

  it('refuses fields of the wrong type with errors, not a crash', async () => {
    await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('excerpt: null', 'excerpt: null\ncoverImage: fern.jpg'));
    await writeFile(join(folder, 'posts/no-route.md'), '---\ntitle: No route\n---\n');
    await writeFile(join(folder, 'posts/one-tag.md'), '---\ntitle: One tag\nroute: /blog/one-tag\ntags: news\n---\n');
    await writeFile(join(folder, 'posts/odd-tags.md'), '---\ntitle: Odd tags\nroute: /blog/odd-tags\ntags: [true, null]\n---\n');
    await writeFile(join(folder, 'posts/list-route.md'), '---\ntitle: List route\nroute: [a, b]\n---\n');
    const refused = await importDoc();
    expect(refused.code).toBe(1);
    const errors = refused.err.split('\n').filter((line) => line.startsWith('!'));
    for (const path of ['hello.md:7', 'no-route.md', 'one-tag.md:4', 'odd-tags.md:4', 'list-route.md:3']) {
      expect(errors.some((line) => line.startsWith(`! posts/${path}  error invalid-item`))).toBe(true);
    }
  });

  it('tracks a new file that took the name of a deleted one, and the folder stays usable', async () => {
    await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/draft.md'), '---\ntitle: Another\nroute: /blog/another\n---\n');
    const first = await importDoc();
    expect(first.out).toMatch(/^A posts\/draft.md +\(new\) +\/blog\/another {2}draft\nD posts\/draft.md +draft +\(needs --delete\)\n/);
    // The deleted item stays, untracked: the next import keeps it, and export gives it a file of its own.
    expect(await importDoc()).toMatchObject({ code: 0, out: expect.stringContaining('Nothing to import') });
    expect((await exportDoc()).code).toBe(0);
    expect(await read('posts/draft-2.md')).toContain('id: "draft"');
    expect(await read('posts/draft.md')).toContain('title: "Another"');
  });

  it('never writes over a file it cannot read, untracked or changed since export', async () => {
    await writeDoc();
    await exportDoc();
    // A tracked file that is now too large to read is a change here.
    const big = `---\ntitle: Big\n---\n${'x'.repeat(1024 * 1024)}`;
    await writeFile(join(folder, 'posts/hello.md'), big);
    expect((await exportDoc()).err).toContain('These files changed since they were exported: posts/hello.md');
    expect(await read('posts/hello.md')).toBe(big);
    // An untracked one keeps its name taken, even with --force.
    await rm(join(folder, '.pb'), { recursive: true });
    await rm(join(folder, 'posts'), { recursive: true });
    await mkdir(join(folder, 'posts'));
    await writeFile(join(folder, 'posts/hello.md'), big);
    expect((await exportDoc('--force')).code).toBe(0);
    expect(await read('posts/hello.md')).toBe(big);
    expect(await read('posts/hello-2.md')).toContain('id: "hello"');
  });

  it('imports into the document after an import --out elsewhere, keeping the edits', async () => {
    await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('Title hello', 'Edited here'));
    expect((await importDoc('--out', join(dir, 'preview.json'))).code).toBe(0);
    expect((await importDoc()).code).toBe(0);
    expect((await readDoc()).content!.posts[0]!.title).toBe('Edited here');
    expect(await read('posts/hello.md')).toContain('title: "Edited here"');
  });

  it('keeps the permissions of a document it writes over', async () => {
    await writeDoc();
    await chmod(docPath, 0o600);
    await exportDoc();
    await writeFile(join(folder, 'posts/hello.md'), (await read('posts/hello.md')).replace('Title hello', 'Changed'));
    expect((await importDoc()).code).toBe(0);
    expect((await stat(docPath)).mode & 0o777).toBe(0o600);
  });

  it('refuses a document it cannot read', async () => {
    await writeFile(docPath, '{ nope');
    expect((await exportDoc()).err).toContain('is not valid JSON');
    await writeFile(docPath, '{"hello":1}');
    expect((await exportDoc()).err).toContain('is not a valid site document');
    expect((await pb('content', 'export', join(dir, 'missing.json'), '--dir', folder)).err).toContain('there is no such file');
    await writeDoc();
    await writeFile(join(dir, 'file'), 'x');
    expect((await pb('content', 'import', docPath, '--dir', join(dir, 'file'))).err).toContain('is not a folder');
  });

  it('refuses, before writing anything, an export the next read would refuse', async () => {
    const tooMuch: [ContentItem[], string][] = [
      [[post('long', { excerpt: 'x'.repeat(17_000) })], 'posts/long.md: the front matter is larger than 16 KiB'],
      [Array.from({ length: 5001 }, (_, i) => post(`p${i}`)), 'posts/ would hold 5001 files, more than 5000'],
    ];
    for (const [posts, message] of tooMuch) {
      await writeDoc(makeDoc(posts));
      const refused = await exportDoc();
      expect(refused).toMatchObject({ code: 1, err: expect.stringContaining(message) });
      expect(refused.err).toContain('nothing was written');
      expect(await listing()).toEqual([]);
    }
    // A document whose path the state cannot hold.
    const odd = join(dir, 'a\nb.json');
    await writeFile(odd, JSON.stringify(makeDoc()));
    expect((await pb('content', 'export', odd, '--dir', folder)).err).toContain('pb cannot record the path of');
    expect(await listing()).toEqual([]);
  });

  it('refuses an import larger than pb reads back, before writing anything', async () => {
    const body = 'a'.repeat(200_000);
    await writeDoc(makeDoc(Array.from({ length: 40 }, (_, i) => post(`p${i}`, { body }))));
    expect((await exportDoc()).code).toBe(0);
    const before = await readFile(docPath, 'utf8');
    for (const name of ['x', 'y', 'z']) await writeFile(join(folder, `posts/${name}.md`), `---\ntitle: ${name}\nroute: /blog/${name}\n---\n\n${body}\n`);
    const refused = await importDoc();
    expect(refused).toMatchObject({ code: 1, err: expect.stringContaining(`${docPath} would be larger than 8 MiB`) });
    expect(await readFile(docPath, 'utf8')).toBe(before);
    expect(await read('posts/x.md')).not.toContain('id:');
  });

  it('writes new ids into their files before the document, so a retry after a failed write adds each item once', async () => {
    await writeDoc();
    await exportDoc();
    await writeFile(join(folder, 'posts/idea.md'), '---\ntitle: Idea\nroute: /blog/idea\n---\n\nSoon.\n');
    const out = join(dir, 'out.json');
    await mkdir(join(out, 'blocked'), { recursive: true });
    const failed = await pb('content', 'import', docPath, '--dir', folder, '--out', out);
    expect(failed).toMatchObject({ code: 1, err: expect.stringContaining(`Cannot write ${out}`) });
    const id = /id: "([^"]+)"/.exec(await read('posts/idea.md'))?.[1];
    expect(id).toMatch(/^post-/);

    await rm(out, { recursive: true });
    expect((await pb('content', 'import', docPath, '--dir', folder, '--out', out)).code).toBe(0);
    expect((await readDoc(out)).content!.posts.filter((item) => item.route === '/blog/idea').map((item) => item.id)).toEqual([id]);
  });

  it('changes no file that changed since it was read', async () => {
    await mkdir(join(folder, 'posts'), { recursive: true });
    await writeFile(join(folder, 'posts/a.md'), 'edited');
    await writeFile(join(folder, 'posts/b.md'), 'b');
    for (const change of [{ path: 'posts/a.md', text: 'new', was: 'read' }, { path: 'posts/b.md', text: 'new', was: null }, { path: 'posts/c.md', was: 'c' }]) {
      await expect(settleFiles(folder, [{ path: 'posts/b.md', was: 'b' }, change])).rejects.toThrow(`${change.path} changed while pb was running. Nothing was written`);
    }
    expect([await read('posts/a.md'), await read('posts/b.md')]).toEqual(['edited', 'b']);
    await settleFiles(folder, [{ path: 'posts/a.md', text: 'new', was: 'edited' }, { path: 'posts/b.md', was: 'b' }, { path: 'posts/c.md', text: 'c', was: null }]);
    expect(await listing()).toEqual(['posts', 'posts/a.md', 'posts/c.md']);
    expect(await read('posts/a.md')).toBe('new');
  });

  it.each([
    [['content'], 'Expected "pb content export" or "pb content import"'],
    [['content', 'sync', 'doc.json'], 'Expected "pb content export" or "pb content import"'],
    [['content', 'export', 'doc.json'], 'Missing --dir'],
    [['content', 'import', '--dir', 'd'], 'Expected exactly one document'],
    [['content', 'export', 'doc.json', '--dir', 'd', '--delete'], '--delete is not an option of "pb content export"'],
    [['content', 'import', 'doc.json', '--dir', 'd', '--force'], '--force is not an option of "pb content import"'],
    [['publish', 'doc.json', '--out', 'o', '--dir', 'd'], '--dir is not an option of "pb publish"'],
  ])('exits 2 for %j', async (argv, message) => {
    const result = await pb(...argv);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
  });
});
