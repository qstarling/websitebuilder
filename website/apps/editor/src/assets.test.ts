import { createEmptyDocument, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import { clearImage, describeAsset, hasBundlableAssets, normalizeServerUrl, placeAsset, pruneAsset, thumbnailUrl, uploadImage, uploadModel } from './assets.js';
import { uploadFailure } from './upload-failure.js';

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

describe('uploadFailure', () => {
  it('gives the server\'s own words, or what else there is to do, offering to sign in only when signed out', () => {
    expect(uploadFailure({ message: 'Too large.' }, 'http://a', false)).toBe('Too large.');
    const unreachable = { message: 'x', unreachable: true as const };
    expect(uploadFailure(unreachable, 'http://a', false)).toBe(
      'The image server at http://a could not be reached. Start pb-assets, sign in to use your account’s, or pick an image already in this site.',
    );
    expect(uploadFailure(unreachable, 'http://a', true)).toBe('The image server at http://a could not be reached. Start pb-assets or pick an image already in this site.');
  });
});

describe('uploadModel', () => {
  const file = new Blob([new Uint8Array([0x67, 0x6c, 0x54, 0x46])], { type: 'model/gltf-binary' });
  const modelRef: AssetRef = {
    id: 'mdl-0123456789abcdef',
    type: 'model',
    url: 'http://127.0.0.1:8787/files/chair.0123456789ab.glb',
    model: {
      file: 'chair.0123456789ab.glb', bytes: 4, sha256: '0'.repeat(64), triangles: 12, vertices: 8, textures: 0,
      bounds: { min: [0, 0, 0], max: [1, 1, 1] }, extensions: [],
    },
  };

  it('posts the model and returns the processed asset', async () => {
    const calls: Call[] = [];
    const result = await uploadModel({ url: 'http://127.0.0.1:8787', token: '' }, file, 'chair.glb', fakeFetch(json(modelRef, 201), calls));
    expect(result).toEqual({ ok: true, asset: modelRef });
    expect(((calls[0]!.init?.body as FormData).get('file') as File).name).toBe('chair.glb');
  });

  // The messages are the pipeline's own (services/asset-pipeline/internal/server/server.go and internal/model).
  it.each([
    [422, 'corrupt-model', 'The GLB chunk lengths do not add up.', 'This model could not be read. The GLB chunk lengths do not add up.'],
    [422, 'model-too-complex', 'The model is too complex: it has 3,000,000 triangles.', 'This model is too complex for the asset pipeline to optimise. The model is too complex: it has 3,000,000 triangles.'],
    [422, 'unsupported-extension', 'KHR_texture_basisu (KTX2) is not supported: export the textures as PNG or JPEG.', 'This model uses a glTF extension the asset pipeline does not accept. KHR_texture_basisu (KTX2) is not supported: export the textures as PNG or JPEG.'],
    [415, 'unsupported-format', 'This is not a JPEG, PNG, GIF, WebP or AVIF image, or a glTF or GLB model.', 'The asset server did not accept that file as a model. This is not a JPEG'],
    [415, 'unsupported-format', 'This server does not accept 3D models.', 'The asset server did not accept that file as a model. This server does not accept 3D models.'],
    [413, 'too-large', 'The file is larger than the 50 MB upload limit.', 'This model is too large for the asset server. The file is larger than the 50 MB upload limit.'],
    [500, 'internal', 'The image could not be processed.', 'The asset server could not optimise this model. Try again, or export it again from your 3D tool.'],
    [401, 'unauthorized', 'An upload token is required.', 'The asset server needs its upload token. Add it under Asset server.'],
  ])('explains a %i %s answer', async (status, code, message, expected) => {
    const fetcher = fakeFetch(json({ error: { code, message } }, status));
    const result = await uploadModel({ url: 'http://127.0.0.1:8787', token: '' }, file, 'x.glb', fetcher);
    expect(result.ok ? '' : result.message).toContain(expected);
    // The server's wording for images never reaches a model's message.
    expect(result.ok ? '' : result.message).not.toContain('The image could not');
  });

  it('refuses an image, or a model the pipeline did not process', async () => {
    for (const body of [asset, { ...modelRef, model: undefined }]) {
      const result = await uploadModel({ url: 'http://127.0.0.1:8787', token: '' }, file, 'x.glb', fakeFetch(json(body)));
      expect(result).toEqual({ ok: false, message: 'The asset server sent back something that is not a processed model asset.' });
    }
  });
});

describe('hasBundlableAssets', () => {
  it('counts a 3D element whose scene has a processed model', () => {
    const doc = docWithImages();
    const pageId = Object.keys(doc.pages)[0]!;
    doc.nodes.m = { id: 'm', type: 'model3d', parentId: pageId, properties: { sceneId: 's', label: 'Chair' } };
    expect(hasBundlableAssets(doc)).toBe(false);
    doc.assets['mdl-1'] = { id: 'mdl-1', type: 'model', url: 'https://x/m.glb' };
    doc.scenes.s = { id: 's', modelAssetId: 'mdl-1', camera: { type: 'perspective' } };
    expect(hasBundlableAssets(doc)).toBe(false);
    doc.assets['mdl-1'].model = {
      file: 'm.0123456789ab.glb', bytes: 1, sha256: '0'.repeat(64), triangles: 1, vertices: 3, textures: 0,
      bounds: { min: [0, 0, 0], max: [1, 1, 1] }, extensions: [],
    };
    expect(hasBundlableAssets(doc)).toBe(true);
  });
});

describe('placing and clearing images', () => {
  it('adds the asset and points the element at it', () => {
    const doc = placeAsset(docWithImages('pic'), 'pic', asset);
    expect(doc.assets[asset.id]).toEqual(asset);
    expect(doc.nodes.pic!.properties).toEqual({ alt: 'x', assetId: asset.id });
    expect(hasBundlableAssets(doc)).toBe(true);
  });

  it('removes an asset when the last element showing it is cleared', () => {
    let doc = placeAsset(placeAsset(docWithImages('a', 'b'), 'a', asset), 'b', asset);
    doc = clearImage(doc, 'a');
    expect(doc.nodes.a!.properties).toEqual({ alt: 'x', src: '' });
    expect(doc.assets[asset.id]).toBeDefined();
    doc = clearImage(doc, 'b');
    expect(doc.assets).toEqual({});
    expect(hasBundlableAssets(doc)).toBe(false);
  });

  it('keeps an asset a cover, a body or the site still uses when the element is cleared', () => {
    const placed = placeAsset(docWithImages('a'), 'a', asset);
    const post = (fields: object) => ({ id: 'p', route: '/blog/p', title: 'P', body: '', ...fields });
    const users: SiteDocument[] = [
      { ...placed, content: { posts: [post({ coverImage: { assetId: asset.id, alt: '' } })], projects: [] } },
      { ...placed, content: { posts: [post({ body: `![A](asset:${asset.id})`, publishedAt: null })], projects: [] } },
      { ...placed, site: { favicon: asset.id } },
    ];
    for (const doc of users) {
      expect(clearImage(doc, 'a').assets[asset.id]).toEqual(asset);
      expect(hasBundlableAssets({ ...clearImage(doc, 'a') })).toBe(true);
    }
    expect(pruneAsset(placed, asset.id)).toBe(placed);
    expect(pruneAsset(placed, 'unknown')).toBe(placed);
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
