import { describe, expect, it } from 'vitest';
import {
  ASSET_ID,
  contentItemAssetIds,
  isLocalUrl,
  createEmptyDocument,
  markdownAssetIds,
  referencedAssetIds,
  setSiteField,
  type SiteDocument,
} from '../index';

describe('isLocalUrl', () => {
  it('matches the addresses of this computer, however they are written', () => {
    for (const url of [
      'http://127.0.0.1:8787/files/a.jpg', 'http://localhost/a', 'HTTPS://LOCALHOST:443', 'http://localhost.:8787/a',
      'http://assets.localhost/a', 'http://[::1]:8787/', 'http://0.0.0.0', 'http://user@127.0.0.1/a', 'http://a:b@localhost/',
      // Written in a form the URL parser normalizes.
      'http://127.1/a', 'http://0x7f.0.0.1/a', 'http://2130706433/', 'http://[0:0:0:0:0:0:0:1]/a', 'http://[::ffff:127.0.0.1]/a', 'http://0/a',
      'http://LocalHost./a',
    ]) expect(isLocalUrl(url), url).toBe(true);
  });

  it('does not match other hosts', () => {
    for (const url of [
      'https://assets.example.com/a.jpg', 'https://localhost.example.com/a', 'https://mylocalhost/a', 'https://127.0.0.1.example.com/',
      'https://example.com/localhost', 'https://example.com/?u=http://localhost', '/assets/a.jpg',
    ]) expect(isLocalUrl(url), url).toBe(false);
  });
});

describe('markdownAssetIds', () => {
  it('finds asset: images in order, once each', () => {
    expect(markdownAssetIds('![A](asset:img-1) and ![B]( asset:img-2 "Title") then ![A again](asset:img-1)')).toEqual(['img-1', 'img-2']);
    expect(markdownAssetIds('No images, ![remote](https://x.test/a.png), [a link](/about).')).toEqual([]);
  });

  it('finds what the renderer resolves: nested brackets, escapes, angle brackets, line breaks', () => {
    expect(markdownAssetIds('![a [b] c](asset:nested)')).toEqual(['nested']);
    expect(markdownAssetIds('![a \\] b](asset:escaped-bracket)')).toEqual(['escaped-bracket']);
    expect(markdownAssetIds('![a](asset:a\\_b) ![b](asset\\:colon)')).toEqual(['a_b', 'colon']);
    expect(markdownAssetIds('![a](<asset:angled>)')).toEqual(['angled']);
    expect(markdownAssetIds('![two\nlines](asset:broken)')).toEqual(['broken']);
  });

  it('counts more than the renderer shows: code spans, and links to asset:', () => {
    expect(markdownAssetIds('`![a](asset:in-code)` and [text](asset:linked)')).toEqual(['in-code', 'linked']);
  });

  it('keeps only valid ids', () => {
    expect(markdownAssetIds(`![a](asset:${'x'.repeat(129)}) ![b](asset:) ![c](asset:${'y'.repeat(128)})`)).toEqual(['y'.repeat(128)]);
    // An id ends where the id characters do: a space or `)` cannot be part of one.
    expect(markdownAssetIds('![a](asset:img 1) ![b](asset:img)1)')).toEqual(['img']);
    expect(ASSET_ID.test('img-0123456789abcdef')).toBe(true);
  });
});

describe('referencedAssetIds', () => {
  const doc = (): SiteDocument => {
    const base = createEmptyDocument();
    return setSiteField(setSiteField(
      {
        ...base,
        pages: { home: { id: 'home', route: '/', title: 'Home', image: 'page-share' } },
        nodes: {
          ...base.nodes,
          picture: { id: 'picture', type: 'image', parentId: null, properties: { assetId: 'node-image' } },
          viewer: { id: 'viewer', type: 'model3d', parentId: null, properties: { sceneId: 'scene' } },
        },
        scenes: { scene: { id: 'scene', modelAssetId: 'model', posterAssetId: 'poster' } as SiteDocument['scenes'][string] },
        content: {
          posts: [
            { id: 'p', route: '/blog/p', title: 'P', body: '![x](asset:body-image)', coverImage: { assetId: 'cover', alt: '' } },
            { id: 'draft', route: '/blog/d', title: 'D', body: '![x](asset:draft-image)', publishedAt: null },
          ],
          projects: [{ id: 'q', route: '/work/q', title: 'Q', body: '', coverImage: { url: 'https://x.test/a.png', alt: '' } }],
        },
      },
      'image',
      'site-share',
    ), 'favicon', 'icon');
  };

  it('lists every source: nodes, scenes, covers, bodies (drafts too), pages and the site', () => {
    expect([...referencedAssetIds(doc())].sort()).toEqual(
      ['body-image', 'cover', 'draft-image', 'icon', 'model', 'node-image', 'page-share', 'poster', 'site-share'].sort(),
    );
  });

  it('reads documents that are not valid without throwing', () => {
    const junk = { pages: { a: 'x', b: { image: 3 } }, nodes: [], content: { posts: [null, { coverImage: 'x', body: 4 }] }, site: 'x' };
    expect(referencedAssetIds(junk as unknown as SiteDocument)).toEqual(new Set());
    expect(contentItemAssetIds(undefined)).toEqual([]);
  });
});
