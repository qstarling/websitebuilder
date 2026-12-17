import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkStore } from './check.js';
import { HostStore } from './store.js';
import { deployTo as deploy, sha256, tempDir } from './test/helpers.js';

let root: string;
let store: HostStore;
beforeEach(async () => {
  root = await tempDir();
  store = await HostStore.open(root);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const deployPath = (site: string, id: string) => join(root, 'sites', site, 'deploys', `${id}.json`);

describe('pb-host check', () => {
  it('finds nothing wrong with a sound store', async () => {
    await deploy(store, 'blog', { 'index.html': 'home', 'about/index.html': 'about' }, { production: true });
    await deploy(store, 'blog', { 'index.html': 'draft' }, { finish: false });
    await mkdir(join(root, 'sites', 'empty'));
    const report = await checkStore(root, { verify: true });
    expect(report).toEqual({ sites: 2, deploys: 2, blobs: 3, problems: [], warnings: [], notes: [] });
  });

  it('reports what is wrong with a damaged store', async () => {
    const live = await deploy(store, 'blog', { 'index.html': 'home', 'a.css': 'css' }, { production: true });
    const pending = await deploy(store, 'blog', { 'index.html': 'next' }, { finish: false });
    const other = await deploy(store, 'docs', { 'index.html': 'docs' }, { production: true });
    // A missing file, a file of the wrong size, and one whose bytes changed (found only with --verify).
    await rm(store.blobPath(sha256('home')));
    await writeFile(store.blobPath(sha256('css')), 'cs');
    await writeFile(store.blobPath(sha256('docs')), 'DOCS');
    expect((await checkStore(root)).problems).toEqual([
      `deploy blog/${live.id}: index.html: the file ${sha256('home')} is missing`,
      `deploy blog/${live.id}: a.css: the file ${sha256('css')} is 2 bytes, not 3`,
    ]);
    expect((await checkStore(root, { verify: true })).problems).toContain(`deploy docs/${other.id}: index.html: the file ${sha256('docs')} does not match its SHA-256`);

    // Production pointing at an unfinished deploy, and at one that is gone; records that do not parse.
    const site = JSON.parse(await readFile(join(root, 'sites', 'blog', 'site.json'), 'utf8'));
    await writeFile(join(root, 'sites', 'blog', 'site.json'), JSON.stringify({ ...site, production: pending.id }));
    await writeFile(join(root, 'sites', 'docs', 'site.json'), JSON.stringify({ production: 'aaaaaaaaaaaa', history: [{ deploy: 'x' }] }));
    await writeFile(deployPath('docs', other.id), '{');
    await writeFile(deployPath('docs', 'bbbbbbbbbbbb'), JSON.stringify({ id: 'cccccccccccc', site: 'docs', status: 'ready', files: {} }));
    await writeFile(deployPath('docs', 'dddddddddddd'), JSON.stringify({ id: 'dddddddddddd', site: 'docs', status: 'ready', files: { '../x': { sha256: 'no', size: 1 } } }));
    await writeFile(join(root, 'sites', 'docs', 'deploys', 'notes.txt'), '');
    await mkdir(join(root, 'sites', 'wiki'));
    await writeFile(join(root, 'sites', 'wiki', 'site.json'), 'nope');
    await mkdir(join(root, 'sites', 'Bad Name'));
    // Leftovers: an old temporary file, a young one, an unreferenced file and stray names.
    await writeFile(join(root, 'blobs', 'ab.tmp-1'), '');
    await mkdir(join(root, 'blobs', 'ab'), { recursive: true });
    await writeFile(join(root, 'blobs', 'ab', `${'0'.repeat(64)}.tmp-old`), '');
    await utimes(join(root, 'blobs', 'ab', `${'0'.repeat(64)}.tmp-old`), new Date(0), new Date(0));
    await writeFile(join(root, 'sites', 'blog', 'site.json.tmp-young'), '');
    await writeFile(join(root, 'blobs', 'ab', `ab${'1'.repeat(62)}`), 'nobody');
    await writeFile(join(root, 'blobs', 'ab', 'stray'), '');

    const report = await checkStore(root);
    expect(report.problems).toEqual(expect.arrayContaining([
      `site blog: production is ${pending.id}, which is not finished`,
      expect.stringMatching(new RegExp(`^deploy docs/${other.id}: .*JSON`)),
      'deploy docs/bbbbbbbbbbbb is not a deploy of docs named bbbbbbbbbbbb',
      'deploy docs/dddddddddddd: "../x" is not a file entry: the path has a ".." segment',
      'sites/docs/deploys/notes.txt is not named <deploy id>.json',
      'site docs: production is aaaaaaaaaaaa, which is missing',
      "site docs: site.json's history is not a list of { deploy, at }",
      expect.stringMatching(/^site wiki: site\.json: Unexpected token/),
    ]));
    expect(report.warnings).toEqual([`blobs/ab/${'0'.repeat(64)}.tmp-old is a temporary file left by a write that did not finish; it can be deleted`]);
    expect(report.notes).toEqual([
      'sites/Bad Name is not a site',
      'blobs/ab/stray is not a stored file',
      'blobs/ab.tmp-1 is not a folder of stored files',
      '2 stored files belong to no deploy; the host deletes them when it next prunes',
    ]);

    await writeFile(join(root, 'sites', 'docs', 'site.json'), JSON.stringify({ production: 7, history: [] }));
    expect((await checkStore(root)).problems).toContain('site docs: site.json has no production deploy id (or null)');
  });

  it('reports a deploys folder it cannot read', async () => {
    await mkdir(join(root, 'sites', 'blog'));
    await writeFile(join(root, 'sites', 'blog', 'deploys'), '');
    expect((await checkStore(root)).problems).toEqual([expect.stringMatching(/^sites\/blog\/deploys cannot be read: ENOTDIR/)]);
  });

  it('refuses a folder that is not a store', async () => {
    await expect(checkStore(join(root, 'nothing'))).rejects.toThrow('There is no pb-host store');
    // Unlike HostStore.open, it creates nothing.
    await expect(stat(join(root, 'nothing'))).rejects.toThrow('ENOENT');
  });
});
