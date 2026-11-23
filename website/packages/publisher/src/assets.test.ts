import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { assetKey, bundleAssets, createZip, fetchAssetLoader, isLocalAssetUrl, publishSite, type AssetLoader } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const htmlOf = (doc: SiteDocument, path: string, options = {}) =>
  String(publishSite(doc, options).files.find((file) => file.path === path)?.content ?? '');

/** A loader over an in-memory folder, recording what was asked for. */
function memoryLoader(files: Record<string, string>) {
  const asked: string[] = [];
  const load: AssetLoader = async (asset) => {
    asked.push(asset.source);
    if (!Object.hasOwn(files, asset.source)) throw new Error('no such file');
    return bytes(files[asset.source] as string);
  };
  return { load, asked };
}

function withImages(srcs: Record<string, string>, routes: Record<string, string> = { home: '/' }): SiteDocument {
  const [firstPage] = Object.keys(routes);
  return makeDoc(
    routes,
    Object.entries(srcs).map(([id, src], index) => node(id, 'image', firstPage as string, { properties: { src }, order: index })),
  );
}

describe('isLocalAssetUrl / assetKey', () => {
  it.each(['img/a.png', './a.png', '/a.png', 'a.png?v=1', '../up/a.png'])('treats %j as local', (url) => {
    expect(isLocalAssetUrl(url)).toBe(true);
  });

  it.each(['https://cdn.example.com/a.png', 'http://x/a.png', '//cdn.example.com/a.png', 'mailto:a@b', '#frag', '?q', ''])(
    'treats %j as not local',
    (url) => expect(isLocalAssetUrl(url)).toBe(false),
  );

  it('normalises the different spellings of one file to one key', () => {
    for (const url of ['img/a b.png', './img/a b.png', '/img/a%20b.png', 'img//a%20b.png?v=2#x', 'img\\a b.png']) {
      expect(assetKey(url)).toBe('img/a b.png');
    }
  });

  it('returns null for a URL that names a folder, not a file', () => {
    expect(assetKey('./')).toBeNull();
    expect(assetKey('img/')).toBeNull();
  });

  it('keeps a malformed escape as written', () => {
    expect(assetKey('100%.png')).toBe('100%.png');
  });
});

describe('publishSite: assets', () => {
  it('lists local image assets and points every page at the copy, relative to the page', () => {
    const doc = makeDoc({ home: '/', post: '/blog/hello' }, [
      node('a', 'image', 'home', { properties: { src: 'img/hero.png' } }),
      node('b', 'image', 'post', { properties: { src: '/img/hero.png' } }),
    ]);
    const result = publishSite(doc);
    expect(result.assets).toEqual([{ source: 'img/hero.png', path: 'assets/hero.png', contentType: 'image/png' }]);
    expect(htmlOf(doc, 'index.html')).toContain('src="assets/hero.png"');
    expect(htmlOf(doc, 'blog/hello/index.html')).toContain('src="../../assets/hero.png"');
  });

  it('resolves images through the document asset table', () => {
    const doc = makeDoc({ home: '/' }, [node('a', 'image', 'home', { properties: { assetId: 'hero' } })]);
    doc.assets = { hero: { id: 'hero', type: 'image', url: 'media/Hero Shot.JPG' } };
    const result = publishSite(doc);
    expect(result.assets).toEqual([{ source: 'media/Hero Shot.JPG', path: 'assets/Hero-Shot.jpg', contentType: 'image/jpeg' }]);
    expect(htmlOf(doc, 'index.html')).toContain('src="assets/Hero-Shot.jpg"');
  });

  it('includes 3D models from scenes', () => {
    const doc = makeDoc({ home: '/' }, [node('m', 'model3d', 'home', { properties: { sceneId: 's' } })]);
    doc.scenes = { s: { id: 's', modelUrl: 'models/robot.glb', camera: { type: 'perspective' } } };
    expect(publishSite(doc).assets).toEqual([{ source: 'models/robot.glb', path: 'assets/robot.glb', contentType: 'model/gltf-binary' }]);
    expect(htmlOf(doc, 'index.html')).toContain('data-model-url="assets/robot.glb"');
  });

  it('leaves remote URLs alone and does not list them', () => {
    const doc = withImages({ a: 'https://cdn.example.com/a.png', b: '//cdn.example.com/b.png' });
    expect(publishSite(doc).assets).toEqual([]);
    expect(htmlOf(doc, 'index.html')).toContain('src="https://cdn.example.com/a.png"');
  });

  it('copies only assets that a published page uses', () => {
    const doc = makeDoc({ home: '/' }, [
      node('a', 'image', 'home', { properties: { src: 'used.png' } }),
      node('detached', 'image', null, { properties: { src: 'unused.png' } }),
    ]);
    doc.assets = { spare: { id: 'spare', type: 'image', url: 'spare.png' } };
    expect(publishSite(doc).assets.map((asset) => asset.source)).toEqual(['used.png']);
  });

  it('gives different files with the same name different paths, stably', () => {
    const doc = withImages({ a: 'one/logo.png', b: 'two/logo.png', c: 'three/LOGO.png', d: 'one/logo.png?again' });
    const first = publishSite(doc);
    expect(first.assets.map((asset) => [asset.source, asset.path])).toEqual([
      ['three/LOGO.png', 'assets/LOGO-3.png'],
      ['two/logo.png', 'assets/logo-2.png'],
      ['one/logo.png', 'assets/logo.png'],
    ]);
    expect(publishSite(doc)).toEqual(first);
  });

  it('makes hostile file names safe', () => {
    const doc = withImages({ a: '../../etc/pa"ss<wd>.png', b: 'CON.png', c: '.hidden', d: `${'x'.repeat(300)}.webp` });
    const paths = publishSite(doc).assets.map((asset) => asset.path);
    expect(paths).toEqual(expect.arrayContaining(['assets/pa-ss-wd.png', 'assets/CON-file.png', 'assets/hidden']));
    for (const path of paths) {
      expect(path).toMatch(/^assets\/[A-Za-z0-9_-]+(?:\.[a-z0-9]+)?$/);
      expect(path.length).toBeLessThanOrEqual('assets/'.length + 100);
    }
    expect(publishSite(doc).assets.find((asset) => asset.path === 'assets/pa-ss-wd.png')?.source).toBe('../../etc/pa"ss<wd>.png');
  });

  it('links the 404 page from the site root, using the site URL path when there is one', () => {
    const doc = makeDoc({ home: '/', missing: '/404' }, [node('a', 'image', 'missing', { properties: { src: 'img/lost.png' } })]);
    expect(htmlOf(doc, '404.html')).toContain('src="/assets/lost.png"');
    expect(htmlOf(doc, '404.html', { siteUrl: 'https://me.github.io/site/' })).toContain('src="/site/assets/lost.png"');
  });

  it('reserves the assets folder, so no page can collide with it', () => {
    const result = publishSite(makeDoc({ home: '/', a: '/assets/logo.png', b: '/Assets' }));
    expect(result.ok).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(['invalid-route', 'invalid-route']);
  });

  it('lists no assets when publishing fails', () => {
    const doc = withImages({ a: 'a.png' }, { home: '/', x: '/x', y: '/x/' });
    expect(publishSite(doc).assets).toEqual([]);
  });
});

describe('bundleAssets', () => {
  it('adds the loaded assets to the files, sorted with the pages', async () => {
    const doc = withImages({ a: 'b.png', z: 'a.svg' });
    const { load, asked } = memoryLoader({ 'b.png': 'PNG', 'a.svg': '<svg/>' });
    const result = await bundleAssets(publishSite(doc), load);
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => [file.path, file.contentType])).toEqual([
      ['assets/a.svg', 'image/svg+xml'],
      ['assets/b.png', 'image/png'],
      ['index.html', 'text/html; charset=utf-8'],
    ]);
    expect(result.files[1]?.content).toEqual(bytes('PNG'));
    expect(asked.sort()).toEqual(['a.svg', 'b.png']);
  });

  it('loads each asset once, however many nodes use it', async () => {
    const { load, asked } = memoryLoader({ 'a.png': 'x' });
    await bundleAssets(publishSite(withImages({ a: 'a.png', b: './a.png', c: '/a.png' })), load);
    expect(asked).toEqual(['a.png']);
  });

  it('fails the whole site, with one error per missing asset, when any asset cannot be loaded', async () => {
    const { load } = memoryLoader({ 'ok.png': 'x' });
    const result = await bundleAssets(publishSite(withImages({ a: 'ok.png', b: 'gone.png', c: 'lost.png' })), load);
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.errors.map((error) => error.code)).toEqual(['missing-asset', 'missing-asset']);
    expect(result.errors[0]?.message).toBe('Asset "gone.png" could not be copied: no such file');
    expect(result.errors[1]?.message).toContain('"lost.png"');
  });

  it('does nothing to a failed result or one with no assets', async () => {
    const loader: AssetLoader = () => Promise.reject(new Error('should not be called'));
    const failed = publishSite(makeDoc({}));
    expect(await bundleAssets(failed, loader)).toBe(failed);
    const plain = publishSite(makeDoc({ home: '/' }));
    expect(await bundleAssets(plain, loader)).toBe(plain);
  });

  it('puts binary assets in the zip byte for byte', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const result = await bundleAssets(publishSite(withImages({ a: 'a.png' })), async () => png);
    const entries = unzipSync(createZip(result.files, { folder: 'site' }));
    expect(entries['site/assets/a.png']).toEqual(png);
    expect(strFromU8(entries['site/index.html'] as Uint8Array)).toContain('src="assets/a.png"');
  });
});

describe('fetchAssetLoader', () => {
  const asset = { source: 'img/hero shot#1.png', path: 'assets/hero-shot-1.png', contentType: 'image/png' };

  it('fetches the encoded source under the prefix and returns its bytes', async () => {
    const urls: string[] = [];
    const load = fetchAssetLoader(async (url) => {
      urls.push(url);
      return { ok: true, status: 200, arrayBuffer: async () => bytes('data').buffer as ArrayBuffer };
    }, '/media/');
    expect(await load(asset)).toEqual(bytes('data'));
    expect(urls).toEqual(['/media/img/hero%20shot%231.png']);
  });

  it('throws with the status when the response is not ok', async () => {
    const load = fetchAssetLoader(async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }));
    await expect(load(asset)).rejects.toThrow('img/hero%20shot%231.png answered 404');
  });
});
