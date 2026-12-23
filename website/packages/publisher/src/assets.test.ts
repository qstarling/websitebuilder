import { createHash } from 'node:crypto';
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { AssetRef, AssetVariant, SiteDocument } from '@portfolio-blog/schema-ts';
import { assetMatches, createZip, fetchAsset, loadAssets, publishSite, type Fetcher, type PublishedAsset } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

/** Bytes standing in for an image, and the file name the pipeline would give them. */
function file(label: string, width: number, ext: 'avif' | 'webp' | 'jpg') {
  const bytes = new TextEncoder().encode(`${label}-${width}-${ext}`);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  return { bytes, name: `${label}-${width}w.${hash}.${ext}` };
}

const SERVER = 'http://127.0.0.1:8787/files';

function asset(id: string, label: string): { ref: AssetRef; bytes: Map<string, Uint8Array> } {
  const bytes = new Map<string, Uint8Array>();
  const variants: AssetVariant[] = [];
  for (const ext of ['avif', 'jpg'] as const) {
    for (const width of [320, 640]) {
      const f = file(label, width, ext);
      bytes.set(f.name, f.bytes);
      variants.push({ url: `${SERVER}/${f.name}`, file: f.name, mimeType: ext === 'jpg' ? 'image/jpeg' : 'image/avif', width, height: width / 2 });
    }
  }
  const fallback = variants[variants.length - 1]!;
  return { ref: { id, type: 'image', url: fallback.url, mimeType: 'image/jpeg', width: 640, height: 320, variants }, bytes };
}

function docWith(assets: AssetRef[], shown: string[], routes: Record<string, string> = { home: '/' }): SiteDocument {
  const doc = makeDoc(routes, shown.map((id, i) => node(`img${i}`, 'image', 'home', { properties: { assetId: id, alt: '' } })));
  return { ...doc, assets: Object.fromEntries(assets.map((a) => [a.id, a])) };
}

describe('publishing with bundled assets', () => {
  const hero = asset('img-hero', 'hero');
  const logo = asset('img-logo', 'logo');
  const unused = asset('img-unused', 'unused');

  it('lists the files of every image shown, once each, and links them under /assets', () => {
    const result = publishSite(docWith([hero.ref, logo.ref, unused.ref], ['img-hero', 'img-logo', 'img-hero']), { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect(result.assets.map((a) => a.path)).toEqual(
      [...hero.bytes.keys(), ...logo.bytes.keys()].map((name) => `assets/${name}`).sort(),
    );
    expect(result.assets.every((a) => a.url.startsWith(SERVER) && a.assetId.startsWith('img-'))).toBe(true);
    const html = result.files.find((f) => f.path === 'index.html')!.content;
    expect(html).toContain(`srcset="/assets/${[...hero.bytes.keys()][0]} 320w`);
    expect(html).not.toContain(SERVER);
    expect(result.warnings.map((w) => w.code)).not.toContain('local-asset');
  });

  it('bundles images that components show on a page, but not those of detached nodes or unused components', () => {
    const base = makeDoc({ home: '/' }, [
      node('inst', 'component', 'home', { properties: { component: 'card' } }),
      node('card', 'container', null, { properties: { label: 'Card' } }),
      node('cardImg', 'image', 'card', { properties: { assetId: 'img-hero', alt: '' } }),
      node('unused', 'container', null, { properties: { label: 'Unused' } }),
      node('unusedImg', 'image', 'unused', { properties: { assetId: 'img-logo', alt: '' } }),
      node('loose', 'image', null, { properties: { assetId: 'img-unused', alt: '' } }),
    ]);
    const doc = { ...base, assets: { 'img-hero': hero.ref, 'img-logo': logo.ref, 'img-unused': unused.ref } };
    const result = publishSite(doc, { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect(new Set(result.assets.map((a) => a.assetId))).toEqual(new Set(['img-hero']));
  });

  it('does not bundle what the children of a leaf show, since they are not rendered', () => {
    const base = makeDoc({ home: '/' }, [
      node('lock', 'locked', 'home', { properties: { label: 'Locked' } }),
      node('hidden', 'image', 'lock', { properties: { assetId: 'img-logo', alt: '' } }),
      node('inst', 'component', 'home', { properties: { component: 'card' } }),
      node('instKid', 'image', 'inst', { properties: { assetId: 'img-unused', alt: '' } }),
      node('card', 'text', null, { properties: { text: 'Card' } }),
      node('cardKid', 'image', 'card', { properties: { assetId: 'img-hero', alt: '' } }),
    ]);
    const doc = { ...base, assets: { 'img-hero': hero.ref, 'img-logo': logo.ref, 'img-unused': unused.ref } };
    const result = publishSite(doc, { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect(result.assets).toEqual([]);
  });

  it('bundles what a page shows when its id is also a detached leaf node', () => {
    const base = makeDoc({ home: '/' }, [
      node('home', 'text', null, { properties: { text: 'Same id as the page' } }),
      node('pic', 'image', 'home', { properties: { assetId: 'img-hero', alt: '' } }),
    ]);
    const result = publishSite({ ...base, assets: { 'img-hero': hero.ref } }, { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect(new Set(result.assets.map((a) => a.assetId))).toEqual(new Set(['img-hero']));
  });

  it('puts the base path in front of bundled files', () => {
    const result = publishSite(docWith([hero.ref], ['img-hero']), { bundleAssets: true, basePath: '/site' });
    expect(result.files.find((f) => f.path === 'index.html')!.content).toContain('src="/site/assets/hero-640w.');
    // The files themselves still go at the root of the output.
    expect(result.assets[0]!.path.startsWith('assets/')).toBe(true);
  });

  it('links the pipeline instead when not bundling, and warns when it is this computer', () => {
    const result = publishSite(docWith([hero.ref], ['img-hero']));
    expect(result.assets).toEqual([]);
    expect(result.files.find((f) => f.path === 'index.html')!.content).toContain(`${SERVER}/hero-320w.`);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'local-asset', assetId: 'img-hero' }));
    expect(result.warnings.find((w) => w.code === 'local-asset')!.message).toContain('127.0.0.1:8787');

    const remote: AssetRef = JSON.parse(JSON.stringify(hero.ref).replaceAll('http://127.0.0.1:8787', 'https://assets.example.com'));
    expect(publishSite(docWith([remote], ['img-hero'])).warnings.map((w) => w.code)).not.toContain('local-asset');
  });

  it('warns about an image without variants on this computer even when bundling, since no file of it is copied', () => {
    const plain: AssetRef = { id: 'img-plain', type: 'image', url: 'http://localhost:3000/fern.png' };
    const doc = docWith([plain], ['img-plain']);
    const result = publishSite(doc, { bundleAssets: true });
    expect(result.assets).toEqual([]);
    expect(result.files.find((f) => f.path === 'index.html')!.content).toContain('src="http://localhost:3000/fern.png"');
    expect(result.warnings.filter((w) => w.assetId === 'img-plain').map((w) => w.code)).toEqual(['local-asset']);
    // A post's cover and an image in its body are the same.
    const post = { id: 'p', route: '/blog/p', title: 'P', publishedAt: '2024-01-01T00:00:00Z', body: '![A fern](asset:img-plain)', coverImage: { assetId: 'img-plain', alt: 'A fern' } };
    const withPost = { ...makeDoc({ home: '/' }, []), assets: { 'img-plain': plain }, content: { posts: [post], projects: [] } } as SiteDocument;
    expect(publishSite(withPost, { bundleAssets: true }).warnings).toContainEqual(expect.objectContaining({ code: 'local-asset', assetId: 'img-plain' }));
    // A processed image, its fallback variants copied, is bundled and not warned about.
    expect(publishSite(docWith([hero.ref], ['img-hero']), { bundleAssets: true }).warnings.map((w) => w.code)).not.toContain('local-asset');
  });

  it('bundles the images a post body shows, but not one written in a code span, which shows as text', () => {
    const body = '![A hero](asset:img-hero) and `![a logo](asset:img-logo)`';
    const post = { id: 'p', route: '/blog/p', title: 'P', publishedAt: '2024-01-01T00:00:00Z', body };
    const doc = { ...makeDoc({ home: '/' }, []), assets: { 'img-hero': hero.ref, 'img-logo': logo.ref }, content: { posts: [post], projects: [] } } as SiteDocument;
    const result = publishSite(doc, { bundleAssets: true });
    expect(new Set(result.assets.map((a) => a.assetId))).toEqual(new Set(['img-hero']));
  });

  it('refuses a page that would publish inside a bundled file', () => {
    const name = [...hero.bytes.keys()][0]!;
    const result = publishSite(docWith([hero.ref], ['img-hero'], { home: '/', clash: `/assets/${name}` }), { bundleAssets: true });
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'path-conflict', pageId: 'clash' }));
    expect(result.assets).toEqual([]);
    // A page at /assets itself is fine.
    expect(publishSite(docWith([hero.ref], ['img-hero'], { home: '/', a: '/assets' }), { bundleAssets: true }).ok).toBe(true);
  });
});

describe('loadAssets', () => {
  const hero = asset('img-hero', 'hero');
  const published = publishSite(docWith([hero.ref], ['img-hero']), { bundleAssets: true }).assets;

  it('loads every file and checks it against the hash in its name', async () => {
    const loaded = await loadAssets(published, async (a) => hero.bytes.get(a.file)!);
    expect(loaded.failures).toEqual([]);
    expect(loaded.files.map((f) => f.path)).toEqual(published.map((a) => a.path));
  });

  it('reports files that fail to load or do not match, without stopping', async () => {
    const [first, second] = published;
    const loaded = await loadAssets(published, async (a) => {
      if (a === first) throw new Error('connection refused');
      if (a === second) return new TextEncoder().encode('tampered');
      return hero.bytes.get(a.file)!;
    });
    expect(loaded.failures).toEqual([
      { asset: first, reason: 'connection refused' },
      { asset: second, reason: 'its content does not match the hash in its name' },
    ]);
    expect(loaded.files).toHaveLength(published.length - 2);
  });

  it('checks the full SHA-256 when the document has it', async () => {
    const bytes = new TextEncoder().encode('hero-320-avif');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const named = { ...published[0]!, file: `hero-320w.${sha256.slice(0, 12)}.avif` };
    // A copy made to match the 12 digits in the name, but not the rest.
    const lookalike = new TextEncoder().encode('forged');
    const forged = { ...named, sha256: sha256.slice(0, 12) + createHash('sha256').update(lookalike).digest('hex').slice(12) };
    expect(await assetMatches({ ...named, sha256 }, bytes)).toBe(true);
    expect(await assetMatches(forged, bytes)).toBe(false);
    // A full hash that contradicts the name, or is malformed, vouches for nothing.
    expect(await assetMatches({ ...named, sha256: 'f'.repeat(64) }, bytes)).toBe(false);
    expect(await assetMatches({ ...named, sha256: sha256.toUpperCase() }, bytes)).toBe(false);
    // Without one, as in documents from before the pipeline wrote it, the name's digits decide.
    expect(await assetMatches(named, bytes)).toBe(true);
  });

  it('carries each variant\'s SHA-256 into the files to bundle, and reports a mismatch against it', async () => {
    const withHashes: AssetRef = {
      ...hero.ref,
      variants: hero.ref.variants!.map((v) => ({ ...v, sha256: createHash('sha256').update(hero.bytes.get(v.file)!).digest('hex') })),
    };
    const assets = publishSite(docWith([withHashes], ['img-hero']), { bundleAssets: true }).assets;
    expect(assets.every((a) => a.sha256?.startsWith(a.file.split('.')[1]!))).toBe(true);
    const loaded = await loadAssets(assets, async (a) => (a === assets[0] ? new TextEncoder().encode('tampered') : hero.bytes.get(a.file)!));
    expect(loaded.failures).toEqual([{ asset: assets[0], reason: 'its content does not match its SHA-256' }]);
    expect(loaded.files).toHaveLength(assets.length - 1);
    // Documents without the field still publish, checked by name.
    expect(published.every((a) => a.sha256 === undefined)).toBe(true);
  });

  it('rejects a file name without a hash', async () => {
    const bad = { ...published[0]!, file: 'hero.jpg' } as PublishedAsset;
    expect(await assetMatches(bad, new Uint8Array())).toBe(false);
  });

  it('fetches over HTTP and reports error statuses', async () => {
    const a = published[0]!;
    const ok = (async () => new Response(hero.bytes.get(a.file) as Uint8Array<ArrayBuffer>)) as Fetcher;
    expect(await fetchAsset(a, ok)).toEqual(hero.bytes.get(a.file));
    const missing = (async () => new Response('nope', { status: 404 })) as Fetcher;
    await expect(fetchAsset(a, missing)).rejects.toThrow('answered 404');
  });

  it('refuses to fetch anything but an http(s) address, without making the request', async () => {
    const calls: string[] = [];
    const spy = (async (url: string) => {
      calls.push(url);
      return new Response('x');
    }) as Fetcher;
    for (const url of ['file:///etc/passwd', 'data:image/png;base64,AAAA', '/files/hero.jpg', 'ftp://host/x.jpg', 'http://', ' https://host/x.jpg', 'javascript:alert(1)', 'https://exa mple.com/x.jpg', 'https://[::1/x.jpg', 'https://host:99999/x.jpg', 'https://a%zz/x.jpg']) {
      await expect(fetchAsset({ ...published[0]!, url }, spy)).rejects.toThrow('is not an http(s) address');
    }
    expect(calls).toEqual([]);
    await fetchAsset({ ...published[0]!, url: 'HTTPS://assets.example/x.jpg' }, spy);
    expect(calls).toEqual(['HTTPS://assets.example/x.jpg']);
  });

  it('zips images next to the pages, byte for byte', async () => {
    const result = publishSite(docWith([hero.ref], ['img-hero']), { bundleAssets: true });
    const loaded = await loadAssets(result.assets, async (a) => hero.bytes.get(a.file)!);
    const entries = unzipSync(createZip([...result.files, ...loaded.files], { folder: 'site' }));
    expect(strFromU8(entries['site/index.html']!)).toContain('/assets/');
    for (const a of result.assets) expect(entries[`site/${a.path}`]).toEqual(hero.bytes.get(a.file));
  });
});
