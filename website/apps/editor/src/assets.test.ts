import { createEmptyDocument, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import { clearImage, describeAsset, hasBundlableImages, normalizeServerUrl, placeAsset, thumbnailUrl, uploadImage } from './assets.js';

const asset: AssetRef = {
  id: 'img-0123456789abcdef',
  type: 'image',
  url: 'http://127.0.0.1:8787/files/hero-640w.0123456789ab.jpg',
  mimeType: 'image/jpeg',
  width: 3000,
  height: 2000,
  variants: [
    { url: 'http://127.0.0.1:8787/files/hero-640w.0123456789ab.jpg', file: 'hero-640w.0123456789ab.jpg', mimeType: 'image/jpeg', width: 640, height: 427 },
    { url: 'http://127.0.0.1:8787/files/hero-320w.0123456789ab.avif', file: 'hero-320w.0123456789ab.avif', mimeType: 'image/avif', width: 320, height: 213 },
  ],
  metadata: { originalName: 'hero.jpg' },
};

function docWithImages(...ids: string[]): SiteDocument {
  const doc = createEmptyDocument();
  const pageId = Object.keys(doc.pages)[0]!;
  for (const id of ids) doc.nodes[id] = { id, type: 'image', parentId: pageId, properties: { src: '', alt: 'x' } };
  return doc;
}

type Call = { url: string; init: RequestInit | undefined };
function fakeFetch(response: Response | Error, calls: Call[] = []) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('uploadImage', () => {
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });

  it('posts the file as a form and returns the asset', async () => {
    const calls: Call[] = [];
    const result = await uploadImage({ url: 'http://127.0.0.1:8787/', token: 't0k' }, file, 'hero.jpg', fakeFetch(json(asset, 201), calls));
    expect(result).toEqual({ ok: true, asset });
    expect(calls[0]!.url).toBe('http://127.0.0.1:8787/v1/assets');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.headers).toEqual({ 'X-PB-Upload': '1', Authorization: 'Bearer t0k' });
    const sent = (calls[0]!.init?.body as FormData).get('file') as File;
    expect(sent.name).toBe('hero.jpg');
  });

  it('sends no Authorization header without a token, but always the upload header', async () => {
    const calls: Call[] = [];
    await uploadImage({ url: 'http://127.0.0.1:8787', token: '' }, file, 'a.jpg', fakeFetch(json(asset), calls));
    expect(calls[0]!.init?.headers).toEqual({ 'X-PB-Upload': '1' });
  });

  it.each([
    ['the server is down', fakeFetch(new TypeError('Failed to fetch')), 'Could not reach the asset server at http://127.0.0.1:8787'],
    ['it refuses the file', fakeFetch(json({ error: { code: 'unsupported-format', message: 'This is not a JPEG, PNG, GIF, WebP or AVIF image.' } }, 415)), 'This is not a JPEG'],
    ['it refuses the page origin', fakeFetch(json({ error: { code: 'forbidden-origin', message: 'Uploads from http://x are not allowed. Start the server with -allow-origin http://x to allow them.' } }, 403)), '-allow-origin http://x'],
    ['it needs a token', fakeFetch(json({ error: { code: 'unauthorized', message: 'x' } }, 401)), 'needs its upload token'],
    ['it answers without a body', fakeFetch(new Response('oops', { status: 502 })), 'answered 502'],
    ['it sends something else', fakeFetch(json({ id: 'x', type: 'model', url: 'u' })), 'not an image asset'],
  ])('explains when %s', async (_label, fetcher, message) => {
    const result = await uploadImage({ url: 'http://127.0.0.1:8787', token: '' }, file, 'a.jpg', fetcher);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.message).toContain(message);
  });

  it('needs a server address', async () => {
    const result = await uploadImage({ url: 'not a url', token: '' }, file, 'a.jpg', fakeFetch(json(asset)));
    expect(result).toEqual({ ok: false, message: expect.stringContaining('Set the asset server address') });
  });
});

describe('placing and clearing images', () => {
  it('adds the asset and points the element at it', () => {
    const doc = placeAsset(docWithImages('pic'), 'pic', asset);
    expect(doc.assets[asset.id]).toEqual(asset);
    expect(doc.nodes.pic!.properties).toEqual({ alt: 'x', assetId: asset.id });
    expect(hasBundlableImages(doc)).toBe(true);
  });

  it('removes an asset when the last element showing it is cleared', () => {
    let doc = placeAsset(placeAsset(docWithImages('a', 'b'), 'a', asset), 'b', asset);
    doc = clearImage(doc, 'a');
    expect(doc.nodes.a!.properties).toEqual({ alt: 'x', src: '' });
    expect(doc.assets[asset.id]).toBeDefined();
    doc = clearImage(doc, 'b');
    expect(doc.assets).toEqual({});
    expect(hasBundlableImages(doc)).toBe(false);
  });

  it('leaves the document alone for an unknown element', () => {
    const doc = docWithImages('a');
    expect(placeAsset(doc, 'nope', asset)).toBe(doc);
    expect(clearImage(doc, 'nope')).toBe(doc);
  });
});

describe('helpers', () => {
  it('normalises the server address', () => {
    expect(normalizeServerUrl(' https://assets.example.com/ ')).toBe('https://assets.example.com');
    expect(normalizeServerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeServerUrl('ftp://x')).toBeNull();
    expect(normalizeServerUrl('http://user@host')).toBeNull();
  });

  it('describes an asset and picks the smallest file as its thumbnail', () => {
    expect(describeAsset(asset)).toBe('hero.jpg · 3000×2000 · 2 files');
    expect(describeAsset({ id: 'plain', type: 'image', url: 'https://x/a.png' })).toBe('plain');
    expect(thumbnailUrl(asset)).toBe('http://127.0.0.1:8787/files/hero-320w.0123456789ab.avif');
    expect(thumbnailUrl({ id: 'plain', type: 'image', url: 'https://x/a.png' })).toBe('https://x/a.png');
  });
});
