import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { MANIFEST, run, writeSite } from './index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-cli-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) }, out: () => out.join(''), err: () => err.join('') };
}

async function writeDoc(routes: Record<string, string>, name = 'doc.json'): Promise<string> {
  const doc = createEmptyDocument();
  const [first] = Object.values(doc.pages);
  doc.pages = {};
  for (const [id, route] of Object.entries(routes)) doc.pages[id] = { ...first!, id, route, title: `Title ${id}` };
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(doc));
  return path;
}

const files = async (root: string): Promise<string[]> =>
  ((await readdir(root, { recursive: true })) as string[]).filter((p) => !p.endsWith('.json') || p === MANIFEST).sort();
const exists = (p: string) => stat(p).then(() => true, () => false);

describe('pb publish', () => {
  it('writes the site and a manifest, and exits 0', async () => {
    const doc = await writeDoc({ home: '/', about: '/about' });
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', doc, '--out', out], c.io)).toBe(0);
    expect(c.out()).toContain('Published 2 page(s)');
    expect(await readFile(join(out, 'about/index.html'), 'utf8')).toContain('<title>Title about</title>');
    expect(await files(out)).toEqual(expect.arrayContaining(['about/index.html', 'index.html', MANIFEST]));
  });

  it('adds sitemap and robots with --site-url, and passes --lang', async () => {
    const doc = await writeDoc({ home: '/' });
    const out = join(dir, 'site');
    expect(await run(['publish', doc, '-o', out, '--site-url', 'https://example.com', '--lang', 'de'], capture().io)).toBe(0);
    expect(await readFile(join(out, 'sitemap.xml'), 'utf8')).toContain('https://example.com/');
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('<html lang="de">');
  });

  it('writes nothing and exits 1 when the document cannot be published', async () => {
    const doc = await writeDoc({ home: '/', a: '/x', b: '/x/' });
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', doc, '--out', out], c.io)).toBe(1);
    expect(c.err()).toContain('error:');
    expect(c.err()).toContain('Nothing was written.');
    expect(await exists(out)).toBe(false);
  });

  it('keeps the previous site intact when a later publish fails', async () => {
    const out = join(dir, 'site');
    await run(['publish', await writeDoc({ home: '/' }), '--out', out], capture().io);
    const bad = await writeDoc({ home: '/', a: '/x', b: '/x/' }, 'bad.json');
    expect(await run(['publish', bad, '--out', out], capture().io)).toBe(1);
    expect(await exists(join(out, 'index.html'))).toBe(true);
  });

  it('reports warnings on stderr but still succeeds', async () => {
    const c = capture();
    expect(await run(['publish', await writeDoc({ about: '/about' }), '--out', join(dir, 's')], c.io)).toBe(0);
    expect(c.err()).toContain('warning:');
  });

  it('removes files and empty folders from an earlier publish that are no longer produced', async () => {
    const out = join(dir, 'site');
    await run(['publish', await writeDoc({ home: '/', post: '/blog/post' }), '--out', out], capture().io);
    expect(await exists(join(out, 'blog/post/index.html'))).toBe(true);
    const c = capture();
    await run(['publish', await writeDoc({ home: '/' }, 'two.json'), '--out', out], c.io);
    expect(await exists(join(out, 'blog'))).toBe(false);
    expect(c.out()).toContain('removed 1 stale');
  });

  it('does not touch files it did not write', async () => {
    const out = join(dir, 'site');
    await mkdir(out);
    await writeFile(join(out, 'CNAME'), 'example.com');
    await run(['publish', await writeDoc({ home: '/' }), '--out', out], capture().io);
    await run(['publish', await writeDoc({ home: '/' }, 'again.json'), '--out', out], capture().io);
    expect(await readFile(join(out, 'CNAME'), 'utf8')).toBe('example.com');
  });
});

describe('pb publish: errors', () => {
  it.each([
    [[], 'No command given'],
    [['build', 'x.json', '--out', 'o'], 'Unknown command "build"'],
    [['publish', '--out', 'o'], 'Expected exactly one document'],
    [['publish', 'a.json', 'b.json', '--out', 'o'], 'Expected exactly one document'],
    [['publish', 'a.json'], 'Missing --out'],
    [['publish', 'a.json', '--out', 'o', '--bogus'], 'bogus'],
  ])('exits 2 for %j', async (argv, message) => {
    const c = capture();
    expect(await run(argv, c.io)).toBe(2);
    expect(c.err()).toContain(message);
    expect(c.err()).toContain('Usage:');
  });

  it('prints help to stdout and exits 0', async () => {
    const c = capture();
    expect(await run(['--help'], c.io)).toBe(0);
    expect(c.out()).toContain('Usage:');
  });

  it('exits 1 for a missing file, bad JSON, and a document that is not valid', async () => {
    const out = join(dir, 'site');
    const missing = capture();
    expect(await run(['publish', join(dir, 'nope.json'), '--out', out], missing.io)).toBe(1);
    expect(missing.err()).toContain('Cannot read');

    await writeFile(join(dir, 'bad.json'), '{ nope');
    const bad = capture();
    expect(await run(['publish', join(dir, 'bad.json'), '--out', out], bad.io)).toBe(1);
    expect(bad.err()).toContain('not valid JSON');

    await writeFile(join(dir, 'wrong.json'), '{"hello":1}');
    const wrong = capture();
    expect(await run(['publish', join(dir, 'wrong.json'), '--out', out], wrong.io)).toBe(1);
    expect(wrong.err()).toContain('not a valid site document');
    expect(await exists(out)).toBe(false);
  });

  it('rejects a bad --site-url as a publish error', async () => {
    const c = capture();
    expect(await run(['publish', await writeDoc({ home: '/' }), '--out', join(dir, 's'), '--site-url', 'nope'], c.io)).toBe(1);
    expect(c.err()).toContain('error:');
  });
});

describe('writeSite safety', () => {
  const file = (path: string) => ({ path, content: 'x', contentType: 'text/plain' });

  it.each(['../escape.txt', 'a/../../escape.txt', '/abs.txt', ''])('refuses to write %j outside the output folder', async (path) => {
    const out = join(dir, 'site');
    await expect(writeSite(out, [file(path)])).rejects.toThrow(/outside the output folder/);
    expect(await exists(join(dir, 'escape.txt'))).toBe(false);
  });

  it('writes nothing at all if any one path is unsafe', async () => {
    const out = join(dir, 'site');
    await expect(writeSite(out, [file('ok.txt'), file('../bad.txt')])).rejects.toThrow();
    expect(await exists(join(out, 'ok.txt'))).toBe(false);
  });

  it('ignores manifest entries that point outside the folder, at the manifest itself, or are malformed', async () => {
    const out = join(dir, 'site');
    await mkdir(out);
    const victim = join(dir, 'victim.txt');
    await writeFile(victim, 'keep me');
    await writeFile(join(out, MANIFEST), JSON.stringify({ files: ['../victim.txt', '/etc/hostname', MANIFEST, '', 5, null] }));
    await writeSite(out, [file('index.html')]);
    expect(await readFile(victim, 'utf8')).toBe('keep me');
    expect(JSON.parse(await readFile(join(out, MANIFEST), 'utf8'))).toEqual({ files: ['index.html'] });
  });

  it.each(['not json', '[]', '{"files":"x"}', 'null'])('treats a corrupt manifest (%s) as no previous publish', async (body) => {
    const out = join(dir, 'site');
    await mkdir(out);
    await writeFile(join(out, MANIFEST), body);
    await expect(writeSite(out, [file('index.html')])).resolves.toEqual({ written: 1, removed: 0 });
  });

  it('does not remove through a symlinked folder that leads outside', async () => {
    const out = join(dir, 'site');
    const elsewhere = join(dir, 'elsewhere');
    await mkdir(out);
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'precious.txt'), 'keep');
    await symlink(elsewhere, join(out, 'link'));
    await writeFile(join(out, MANIFEST), JSON.stringify({ files: ['link/precious.txt'] }));
    await writeSite(out, [file('index.html')]);
    expect(await readFile(join(elsewhere, 'precious.txt'), 'utf8')).toBe('keep');
  });
});

describe('pb publish: assets', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

  /** A document with one image per `src` on its home page, plus an `/about/team` page with the first image. */
  async function writeImageDoc(srcs: string[], folder = dir): Promise<string> {
    const doc = createEmptyDocument();
    const [first] = Object.values(doc.pages);
    doc.pages = {
      home: { ...first!, id: 'home', route: '/', title: 'Home' },
      team: { ...first!, id: 'team', route: '/about/team', title: 'Team' },
    };
    doc.nodes = {};
    srcs.forEach((src, index) => {
      doc.nodes[`img${index}`] = { id: `img${index}`, type: 'image', parentId: 'home', order: index, properties: { src, alt: '' } };
    });
    if (srcs[0] !== undefined) doc.nodes.teamImg = { id: 'teamImg', type: 'image', parentId: 'team', properties: { src: srcs[0] } };
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'doc.json');
    await writeFile(path, JSON.stringify(doc));
    return path;
  }

  it("copies local images from the document's folder, byte for byte, and points the pages at them", async () => {
    await mkdir(join(dir, 'img'));
    await writeFile(join(dir, 'img', 'hero shot.png'), png);
    const doc = await writeImageDoc(['img/hero%20shot.png', 'https://cdn.example.com/remote.png']);
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', doc, '--out', out], c.io)).toBe(0);
    expect(c.out()).toContain('Published 2 page(s), 1 asset(s)');
    expect(new Uint8Array(await readFile(join(out, 'assets', 'hero-shot.png')))).toEqual(png);
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('src="assets/hero-shot.png"');
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('src="https://cdn.example.com/remote.png"');
    expect(await readFile(join(out, 'about/team/index.html'), 'utf8')).toContain('src="../../assets/hero-shot.png"');
    expect(JSON.parse(await readFile(join(out, MANIFEST), 'utf8')).files).toContain('assets/hero-shot.png');
  });

  it('reads assets from --assets instead of the document folder', async () => {
    const media = join(dir, 'media');
    await mkdir(media);
    await writeFile(join(media, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const doc = await writeImageDoc(['/logo.svg'], join(dir, 'docs'));
    const out = join(dir, 'site');
    expect(await run(['publish', doc, '--out', out, '--assets', media], capture().io)).toBe(0);
    expect(await readFile(join(out, 'assets', 'logo.svg'), 'utf8')).toContain('<svg');
  });

  it('writes nothing and exits 1 when an asset is missing', async () => {
    const doc = await writeImageDoc(['img/missing.png']);
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', doc, '--out', out], c.io)).toBe(1);
    expect(c.err()).toContain('error: Asset "img/missing.png" could not be copied');
    expect(c.err()).toContain('Nothing was written.');
    expect(await exists(out)).toBe(false);
  });

  it('refuses assets outside the asset folder, by path or through a symlink', async () => {
    const project = join(dir, 'project');
    await mkdir(project);
    await writeFile(join(dir, 'secret.txt'), 'top secret');
    await symlink(join(dir, 'secret.txt'), join(project, 'innocent.png'));
    await symlink(dir, join(project, 'up'));
    const doc = await writeImageDoc(['../secret.txt', 'innocent.png', 'up/secret.txt'], project);
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', doc, '--out', out], c.io)).toBe(1);
    expect(c.err().match(/outside the asset folder/g)).toHaveLength(3);
    expect(await exists(out)).toBe(false);
  });

  it('refuses a folder named like an asset', async () => {
    await mkdir(join(dir, 'pic.png'));
    const c = capture();
    expect(await run(['publish', await writeImageDoc(['pic.png']), '--out', join(dir, 'site')], c.io)).toBe(1);
    expect(c.err()).toContain('is not a file');
  });

  it('removes an asset the next publish no longer uses', async () => {
    await writeFile(join(dir, 'a.png'), png);
    await writeFile(join(dir, 'b.png'), png);
    const out = join(dir, 'site');
    expect(await run(['publish', await writeImageDoc(['a.png']), '--out', out], capture().io)).toBe(0);
    expect(await run(['publish', await writeImageDoc(['b.png']), '--out', out], capture().io)).toBe(0);
    expect(await exists(join(out, 'assets', 'a.png'))).toBe(false);
    expect(await exists(join(out, 'assets', 'b.png'))).toBe(true);
  });
});
