import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyDocument } from '@portfolio-blog/document';
import { MANIFEST, run, writeSite } from './index.js';
import { assetHostWarnings } from './run.js';
import { buildInfo, versionLine } from './version.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-cli-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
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

  it('writes the scene runtime for a site with a 3D scene, and only then', async () => {
    const path = await writeDoc({ home: '/' });
    const doc = JSON.parse(await readFile(path, 'utf8'));
    doc.assets = { chair: { id: 'chair', type: 'model', url: 'https://cdn.example.com/chair.glb' } };
    doc.scenes = { s: { id: 's', modelAssetId: 'chair', camera: { type: 'perspective' } } };
    doc.nodes = { m: { id: 'm', type: 'model3d', parentId: 'home', properties: { sceneId: 's', label: 'Chair' } } };
    await writeFile(path, JSON.stringify(doc));
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', path, '--out', out], c.io)).toBe(0);
    const written = await files(out);
    expect(written.filter((p) => p.startsWith('assets/scene-')).map((p) => p.replace(/\.[0-9a-f]{12}\./, '.<hash>.'))).toEqual([
      'assets/scene-boot.<hash>.js',
      'assets/scene-interaction.<hash>.wasm',
      'assets/scene-viewer.<hash>.js',
    ]);
    const wasm = written.find((p) => p.endsWith('.wasm'))!;
    expect((await readFile(join(out, wasm))).subarray(0, 4).toString('latin1')).toBe('\0asm');
    expect(c.err()).toContain("'wasm-unsafe-eval'");

    const plain = await writeDoc({ home: '/' }, 'plain.json');
    const plainOut = join(dir, 'plain');
    expect(await run(['publish', plain, '--out', plainOut], capture().io)).toBe(0);
    expect((await files(plainOut)).some((p) => p.startsWith('assets/'))).toBe(false);
  });

  it('writes the puzzle runtime for a site with locked content, and the envelope without its plaintext', async () => {
    const out = join(dir, 'locked');
    const c = capture();
    const input = new URL('../../../testdata/documents/valid/locked-v13.json', import.meta.url).pathname;
    expect(await run(['publish', input, '--out', out], c.io)).toBe(0);
    const written = await files(out);
    expect(written.filter((p) => p.startsWith('assets/')).map((p) => p.replace(/\.[0-9a-f]{12}\./, '.<hash>.')).sort()).toEqual([
      'assets/puzzle-boot.<hash>.js',
      'assets/puzzle-checkers.<hash>.js',
      'assets/puzzle-chess.<hash>.js',
      'assets/puzzle-tictactoe.<hash>.js',
      'assets/puzzle-ui.<hash>.js',
    ]);
    const home = await readFile(join(out, 'index.html'), 'utf8');
    expect(home).toMatch(/<script type="module" src="\/assets\/puzzle-boot\.[0-9a-f]{12}\.js"><\/script>/);
    expect(home).toContain('class="pb-lock-data"');
    expect(c.err()).toBe('');
  });

  it('adds sitemap and robots with --site-url, and passes --lang', async () => {
    const doc = await writeDoc({ home: '/' });
    const out = join(dir, 'site');
    expect(await run(['publish', doc, '-o', out, '--site-url', 'https://example.com', '--lang', 'de'], capture().io)).toBe(0);
    expect(await readFile(join(out, 'sitemap.xml'), 'utf8')).toContain('https://example.com/');
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('<html lang="de">');
  });

  it('prefixes links with --base-path', async () => {
    const path = await writeDoc({ home: '/', about: '/about' });
    const doc = JSON.parse(await readFile(path, 'utf8'));
    doc.nodes = { link: { id: 'link', type: 'button', parentId: 'home', properties: { label: 'About', href: '/about' } } };
    await writeFile(path, JSON.stringify(doc));
    const out = join(dir, 'site');
    expect(await run(['publish', path, '-o', out, '--base-path', '/blog'], capture().io)).toBe(0);
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('href="/blog/about"');
    expect(await exists(join(out, 'about/index.html'))).toBe(true);
  });

  it('exits 1 and writes nothing for a bad --base-path', async () => {
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', await writeDoc({ home: '/' }), '-o', out, '--base-path', '/a/../b'], c.io)).toBe(1);
    expect(c.err()).toContain('error:');
    expect(await exists(out)).toBe(false);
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

describe('pb pull and pb push: usage', () => {
  it.each([
    [['pull', 'extra', '--dir', 'd'], '"pb pull" takes no arguments.'],
    [['push', '--dir', 'd', '--project', 'blog'], '--project is not an option of "pb push"'],
    [['push', '--dir', 'd', '--force'], '--force is not an option of "pb push"'],
    [['pull', '--dir', 'd', '-m', 'x'], '--message is not an option of "pb pull"'],
    [['pull', '--dir', 'd', '--delete'], '--delete is not an option of "pb pull"'],
    [['deploy', 'a.json', '--site', 'blog', '--scope', 'deploy'], '--scope is not an option of "pb deploy"'],
    [['pull', '--dir', ''], 'Missing --dir'],
    [['pull', '--dir', 'd', '--project', ''], '--project needs a project\'s id or name.'],
    [['pull', '--dir', 'd', '--configuration', 'a/b'], '"a/b" is not a configuration\'s name.'],
  ])('exits 2 for %j', async (argv, message) => {
    const c = capture();
    expect(await run(argv, c.io)).toBe(2);
    expect(c.err()).toContain(message);
  });

  it('documents them, and their exit codes', async () => {
    const c = capture();
    await run(['--help'], c.io);
    for (const text of ['pb pull --project <id|name> --dir <dir>', 'pb push [--dir <dir>] [-m <message>]', '--scope <scope>', '<name>.remote.md', 'pulled or\npushed']) {
      expect(c.out()).toContain(text);
    }
  });
});

describe('pb version', () => {
  it('prints the version, as a line or as JSON', async () => {
    const c = capture();
    expect(await run(['version'], c.io)).toBe(0);
    expect(c.out()).toBe('pb 0.1.0-dev\n');
    const json = capture();
    expect(await run(['version', '--json'], json.io)).toBe(0);
    expect(JSON.parse(json.out())).toEqual({ version: '0.1.0-dev', commit: '', date: '' });
    const bad = capture();
    expect(await run(['version', 'extra'], bad.io)).toBe(2);
    expect(await run(['publish', 'a.json', '--json'], bad.io)).toBe(2);
  });

  it('reads a release build\'s version beside the module', async () => {
    const base = pathToFileURL(join(dir, 'dist', 'pb.mjs')).href;
    expect(buildInfo(base).version).toBe('0.0.0-dev');
    await mkdir(join(dir, 'dist'));
    await writeFile(join(dir, 'package.json'), '{"version":"1.2.3"}');
    expect(buildInfo(base).version).toBe('1.2.3-dev');
    // What a development build writes (scripts/build-info.mjs).
    await writeFile(join(dir, 'dist', 'build-info.json'), '{}\n');
    expect(buildInfo(base)).toEqual({ version: '1.2.3-dev', commit: '', date: '' });
    await writeFile(join(dir, 'dist', 'build-info.json'), '{"version":"1.2.3","commit":"0123456789abcdef","date":"2026-12-01T00:00:00.000Z"}');
    expect(versionLine('pb', buildInfo(base))).toBe('pb 1.2.3 (commit 0123456789ab, 2026-12-01T00:00:00.000Z)\n');
    await writeFile(join(dir, 'dist', 'build-info.json'), '{"version":"1.2.4"}');
    expect(buildInfo(base)).toEqual({ version: '1.2.4', commit: '', date: '' });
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

  describe('does not write through symlinks', () => {
    const setup = async () => {
      const out = join(dir, 'site');
      const elsewhere = join(dir, 'elsewhere');
      await mkdir(out);
      await mkdir(elsewhere);
      await writeFile(join(elsewhere, 'precious.txt'), 'keep');
      return { out, elsewhere };
    };

    it('refuses a symlinked folder that leads outside, and writes nothing', async () => {
      const { out, elsewhere } = await setup();
      await symlink(elsewhere, join(out, 'link'));
      await expect(writeSite(out, [file('index.html'), file('link/precious.txt')])).rejects.toThrow(/symlink/);
      expect(await readFile(join(elsewhere, 'precious.txt'), 'utf8')).toBe('keep');
      expect(await exists(join(out, 'index.html'))).toBe(false);
    });

    it('refuses to create new folders under a symlinked folder that leads outside', async () => {
      const { out, elsewhere } = await setup();
      await symlink(elsewhere, join(out, 'link'));
      await expect(writeSite(out, [file('link/new/deep.txt')])).rejects.toThrow(/outside the output folder/);
      expect(await exists(join(elsewhere, 'new'))).toBe(false);
    });

    it('refuses to overwrite a file that is a symlink', async () => {
      const { out, elsewhere } = await setup();
      await symlink(join(elsewhere, 'precious.txt'), join(out, 'index.html'));
      await expect(writeSite(out, [file('index.html')])).rejects.toThrow(/to a symlink/);
      expect(await readFile(join(elsewhere, 'precious.txt'), 'utf8')).toBe('keep');
    });

    it('refuses when the manifest is a symlink', async () => {
      const { out, elsewhere } = await setup();
      await symlink(join(elsewhere, 'precious.txt'), join(out, MANIFEST));
      await expect(writeSite(out, [file('index.html')])).rejects.toThrow(/to a symlink/);
      expect(await readFile(join(elsewhere, 'precious.txt'), 'utf8')).toBe('keep');
      expect(await exists(join(out, 'index.html'))).toBe(false);
    });

    it('treats names that merely start with two dots as ordinary folders', async () => {
      const { out } = await setup();
      await mkdir(join(out, '..assets'));
      await symlink(join(out, '..assets'), join(out, 'alias'));
      await writeSite(out, [file('..assets/page.html'), file('..x.html'), file('alias/other.html')]);
      expect(await readFile(join(out, '..assets', 'page.html'), 'utf8')).toBe('x');
      expect(await readFile(join(out, '..assets', 'other.html'), 'utf8')).toBe('x');
      expect(await readFile(join(out, '..x.html'), 'utf8')).toBe('x');
    });

    it('still writes through a symlinked folder that stays inside', async () => {
      const { out } = await setup();
      await mkdir(join(out, 'real'));
      await symlink(join(out, 'real'), join(out, 'alias'));
      await writeSite(out, [file('alias/page.html')]);
      expect(await readFile(join(out, 'real', 'page.html'), 'utf8')).toBe('x');
    });

    it('works when the output folder itself is reached through a symlink', async () => {
      const { out } = await setup();
      const viaLink = join(dir, 'site-link');
      await symlink(out, viaLink);
      await expect(writeSite(viaLink, [file('a/index.html')])).resolves.toEqual({ written: 1, removed: 0 });
      expect(await readFile(join(out, 'a', 'index.html'), 'utf8')).toBe('x');
    });
  });
});

describe('pb publish with bundled images', () => {
  /** A store folder like the asset pipeline's, holding one image in two files, and a document showing it. */
  async function setup(show = true) {
    const { createHash } = await import('node:crypto');
    const store = join(dir, 'asset-store');
    await mkdir(join(store, 'files'), { recursive: true });
    const variants = [];
    for (const [width, ext, type] of [[320, 'webp', 'image/webp'], [320, 'jpg', 'image/jpeg']] as const) {
      const bytes = Buffer.from(`pixels ${width} ${ext}`);
      const file = `hero-${width}w.${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.${ext}`;
      await writeFile(join(store, 'files', file), bytes);
      variants.push({ url: `http://127.0.0.1:8787/files/${file}`, file, mimeType: type, width, height: 160 });
    }
    const path = await writeDoc({ home: '/' });
    const doc = JSON.parse(await readFile(path, 'utf8'));
    doc.assets = { 'img-hero': { id: 'img-hero', type: 'image', url: variants[1]!.url, mimeType: 'image/jpeg', variants } };
    doc.nodes = show ? { pic: { id: 'pic', type: 'image', parentId: 'home', properties: { assetId: 'img-hero', alt: 'Hero' } } } : {};
    await writeFile(path, JSON.stringify(doc));
    return { path, store, names: variants.map((v) => v.file) };
  }

  it('copies the images from the store into assets/ and links them there', async () => {
    const { path, store, names } = await setup();
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', path, '--out', out, '--asset-store', store], c.io)).toBe(0);
    expect(c.out()).toContain('2 image files');
    for (const name of names) {
      expect(await readFile(join(out, 'assets', name))).toEqual(await readFile(join(store, 'files', name)));
    }
    const html = await readFile(join(out, 'index.html'), 'utf8');
    expect(html).toContain(`srcset="/assets/${names[0]} 320w"`);
    expect(html).not.toContain('127.0.0.1');
    expect(c.err()).not.toContain('local-asset');

    // Images no longer shown are removed by the next publish, like any other stale file.
    const doc = JSON.parse(await readFile(path, 'utf8'));
    doc.nodes = {};
    await writeFile(path, JSON.stringify(doc));
    expect(await run(['publish', path, '--out', out, '--asset-store', store], capture().io)).toBe(0);
    expect(await exists(join(out, 'assets'))).toBe(false);
  });

  it('writes nothing when an image is missing or does not match its name', async () => {
    const { path, store, names } = await setup();
    await writeFile(join(store, 'files', names[0]!), 'corrupted');
    await rm(join(store, 'files', names[1]!));
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', path, '--out', out, '--asset-store', store], c.io)).toBe(1);
    expect(c.err()).toContain(`image ${names[0]} (asset "img-hero"): its content does not match`);
    expect(c.err()).toContain(`image ${names[1]} (asset "img-hero"): ENOENT`);
    expect(c.err()).toContain('Nothing was written.');
    expect(await exists(out)).toBe(false);
  });

  it('links the pipeline without bundling, and warns that it is local', async () => {
    const { path } = await setup();
    const out = join(dir, 'site');
    const c = capture();
    expect(await run(['publish', path, '--out', out], c.io)).toBe(0);
    expect(c.err()).toContain('warning: Image "img-hero" is served from this computer (127.0.0.1:8787)');
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('http://127.0.0.1:8787/files/');
  });

  /** The setup document with its files served from `urls` instead, by index. */
  async function pointAt(path: string, urls: string[]) {
    const doc = JSON.parse(await readFile(path, 'utf8'));
    const variants = doc.assets['img-hero'].variants.map((v: { url: string }, i: number) => ({ ...v, url: urls[i] }));
    doc.assets['img-hero'] = { ...doc.assets['img-hero'], url: variants[1].url, variants };
    await writeFile(path, JSON.stringify(doc));
  }

  it('downloads with --bundle-assets, and refuses an address that is not http(s) before any request', async () => {
    const { path, store, names } = await setup();
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response(await readFile(join(store, 'files', url.split('/').pop()!)));
    });
    const out = join(dir, 'site');
    expect(await run(['publish', path, '--out', out, '--bundle-assets'], capture().io)).toBe(0);
    expect(requested.sort()).toEqual(names.map((n) => `http://127.0.0.1:8787/files/${n}`).sort());

    requested.length = 0;
    await pointAt(path, [`file://${join(store, 'files', names[0]!)}`, `http://127.0.0.1:8787/files/${names[1]}`]);
    const again = join(dir, 'again');
    const c = capture();
    expect(await run(['publish', path, '--out', again, '--bundle-assets'], c.io)).toBe(1);
    expect(c.err()).toContain(`image ${names[0]} (asset "img-hero"): "file://`);
    expect(c.err()).toContain('is not an http(s) address');
    expect(c.err()).toContain('Nothing was written.');
    expect(requested.every((url) => url.startsWith('http://'))).toBe(true);
    expect(await exists(again)).toBe(false);
  });

  it('warns before downloading from several hosts or a private network address', async () => {
    const { path, store, names } = await setup();
    vi.stubGlobal('fetch', async (url: string) => new Response(await readFile(join(store, 'files', url.split('/').pop()!))));
    await pointAt(path, [`http://169.254.169.254/latest/${names[0]}`, `https://assets.example/files/${names[1]}`]);
    const c = capture();
    expect(await run(['publish', path, '--out', join(dir, 'site'), '--bundle-assets'], c.io)).toBe(0);
    expect(c.err()).toContain('warning: the images come from 2 hosts, not one asset pipeline: 169.254.169.254 (1), assets.example (1).');
    expect(c.err()).toContain('warning: images are downloaded from 169.254.169.254, a private network address.');

    // Reading from the store downloads nothing, so there is nothing to warn about.
    const local = capture();
    expect(await run(['publish', path, '--out', join(dir, 'site'), '--asset-store', store], local.io)).toBe(0);
    expect(local.err()).not.toContain('hosts');
  });
});

describe('assetHostWarnings', () => {
  const at = (url: string) => ({ path: 'assets/x', file: 'x', url, mimeType: 'image/jpeg', assetId: 'a' });

  it('says nothing for one public or local pipeline', () => {
    expect(assetHostWarnings([at('https://cdn.example/a.jpg'), at('https://cdn.example/b.jpg')])).toEqual([]);
    expect(assetHostWarnings([at('http://127.0.0.1:8787/files/a.jpg'), at('http://127.0.0.1:8787/files/b.jpg')])).toEqual([]);
    expect(assetHostWarnings([])).toEqual([]);
  });

  it('lists every host, most files first, when there is more than one', () => {
    const warnings = assetHostWarnings([at('https://a.example/1'), at('https://b.example/1'), at('https://b.example/2'), at('https://a.example:8443/1')]);
    expect(warnings).toEqual([expect.stringContaining('3 hosts, not one asset pipeline: b.example (2), a.example (1), a.example:8443 (1).')]);
  });

  it('flags private, link-local and unique-local addresses, but not public ones that look alike', () => {
    for (const host of ['10.1.2.3', '192.168.0.10', '172.16.0.1', '172.31.255.1', '169.254.169.254', '[fd00::1]', '[fe80::1]']) {
      expect(assetHostWarnings([at(`http://${host}/x.jpg`)])).toEqual([`images are downloaded from ${host}, a private network address.`]);
    }
    for (const host of ['172.32.0.1', '11.0.0.1', '192.169.0.1', '10.example.com', '[2001:db8::1]']) {
      expect(assetHostWarnings([at(`http://${host}/x.jpg`)])).toEqual([]);
    }
  });

  it('leaves addresses that are not http(s) to fetchAsset', () => {
    expect(assetHostWarnings([at('file:///etc/passwd'), at('not a url'), at('https://cdn.example/a.jpg')])).toEqual([]);
  });
});
