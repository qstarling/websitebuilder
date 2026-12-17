import { markdownAssetIds } from '@portfolio-blog/document/helpers';
import type { AssetRef, AssetVariant, ContentItem, SiteDocument } from '@portfolio-blog/schema-ts';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assetPicture } from './assets.js';
import { renderContentItem, renderContentListing } from './content.js';
import { markdownAssetIdsResolved, markdownImageUrls, renderMarkdown } from './markdown.js';
import { renderPage } from './page.js';
import { makeDoc, node } from './test/fixtures.js';
import type { RenderWarning } from './types.js';

const BASE = 'https://assets.example.com/files';

function variant(width: number, ext: 'avif' | 'webp' | 'jpg' | 'png'): AssetVariant {
  const mimeType = ({ avif: 'image/avif', webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' } as const)[ext];
  const file = `fern-${width}w.0123456789ab.${ext}`;
  return { url: `${BASE}/${file}`, file, mimeType, width, height: width / 2, bytes: width * 10 };
}

const fern: AssetRef = {
  id: 'img-fern',
  type: 'image',
  url: `${BASE}/fern-640w.0123456789ab.jpg`,
  mimeType: 'image/jpeg',
  variants: [variant(320, 'avif'), variant(640, 'avif'), variant(320, 'jpg'), variant(640, 'jpg')],
};
const plain: AssetRef = { id: 'img-plain', type: 'image', url: `${BASE}/plain.png` };
const model: AssetRef = { id: 'chair', type: 'model', url: `${BASE}/chair.glb` };
const assets = { [fern.id]: fern, [plain.id]: plain, [model.id]: model };

/** `body` rendered with the document's assets, as a post's body is. */
function md(body: string, options: { basePath?: string; assetPath?: string } = {}) {
  const warnings: RenderWarning[] = [];
  const doc = makeDoc([], { assets });
  const basePath = options.basePath ?? '';
  const html = renderMarkdown(body, {
    basePath,
    warn: (warning) => warnings.push(warning),
    resolveAsset: (id) => assetPicture(doc, id, basePath, options.assetPath),
  });
  return { html, warnings };
}

const SIZES = 'sizes="(min-width: 704px) 656px, 100vw"';

describe('asset: images in Markdown', () => {
  it('render as a picture with a source per modern format, a srcset and the column sizes', () => {
    const { html, warnings } = md('![A fern](asset:img-fern "Fronds")');
    expect(html).toBe(
      `<p><picture class="pb-picture"><source type="image/avif" srcset="${BASE}/fern-320w.0123456789ab.avif 320w, ${BASE}/fern-640w.0123456789ab.avif 640w" ${SIZES}>` +
        `<img title="Fronds" src="${BASE}/fern-640w.0123456789ab.jpg" srcset="${BASE}/fern-320w.0123456789ab.jpg 320w, ${BASE}/fern-640w.0123456789ab.jpg 640w" ${SIZES} ` +
        'width="640" height="320" alt="A fern" loading="lazy" decoding="async"></picture></p>',
    );
    expect(warnings).toEqual([]);
  });

  it('link the bundled copies, with the base path, when assets are bundled', () => {
    const { html } = md('![A fern](asset:img-fern)', { basePath: '/site', assetPath: '/assets' });
    expect(html).toContain('srcset="/site/assets/fern-320w.0123456789ab.jpg 320w, /site/assets/fern-640w.0123456789ab.jpg 640w"');
    expect(html).toContain('src="/site/assets/fern-640w.0123456789ab.jpg"');
    expect(html).not.toContain(BASE);
  });

  it('show an asset without variants from its own address', () => {
    expect(md('![Plain](asset:img-plain)').html).toBe(`<p><img src="${BASE}/plain.png" alt="Plain" loading="lazy" decoding="async"></p>`);
  });

  it('drop a missing asset or one that is not an image, with a warning', () => {
    expect(md('![Gone](asset:img-gone)')).toEqual({
      html: '<p></p>',
      warnings: [{ code: 'missing-asset', message: 'The image "asset:img-gone" was left out: the site has no such asset.' }],
    });
    expect(md('![Chair](asset:chair)')).toEqual({
      html: '<p></p>',
      warnings: [{ code: 'invalid-url', message: 'The image "asset:chair" was left out: that asset is not an image.' }],
    });
    expect(md('![Proto](asset:__proto__)').warnings.map((warning) => warning.code)).toEqual(['missing-asset']);
  });

  it('stay text in a code span, and need the whole destination to be an id', () => {
    expect(md('`![A fern](asset:img-fern)`').html).toBe('<p><code>![A fern](asset:img-fern)</code></p>');
    for (const body of ['![A](asset:img fern)', '![A](asset:img(fern))', '![A](asset:img-fern\\))', '![A](asset:img-fern?x)']) {
      expect(md(body).html, body).not.toContain('picture');
    }
    expect(md('![A](<asset:img fern>)').warnings.map((warning) => warning.code)).toEqual(['invalid-url']);
    // Space before the id, which only `<…>` can hold, is not let go either: document's markdownAssetIds would miss it.
    for (const body of ['![A](< asset:img-fern>)', '![A](<\tasset:img-fern>)', '![A](<\u00a0asset:img-fern>)']) {
      expect(md(body).html, body).not.toContain('picture');
    }
    expect(md('![A](<asset:img-fern >)').html).toContain('picture');
  });

  it('escape the alt text and title', () => {
    const { html } = md('![a "quoted" <b>](asset:img-plain \'it"s\')');
    expect(html).toContain('title="it&quot;s"');
    expect(html).toContain('alt="a &quot;quoted&quot; &lt;b&gt;"');
  });

  it('warn about a shown image without alt text, naming it by its place in the body', () => {
    const { warnings } = md('![First](asset:img-fern)\n\n![](asset:img-plain) and ![ ](https://images.example.com/a.png) ![](asset:img-gone)');
    expect(warnings).toEqual([
      { code: 'missing-alt', message: 'Image 2 (asset:img-plain) has no alt text; describe it.', body: true },
      { code: 'missing-alt', message: 'Image 3 (https://images.example.com/a.png) has no alt text; describe it.', body: true },
      { code: 'missing-asset', message: 'The image "asset:img-gone" was left out: the site has no such asset.' },
    ]);
  });

  it('do not warn about an image in another image\'s alt text, which is not shown', () => {
    const outer = md('![Outer ![](https://images.example.com/inner.png)](https://images.example.com/outer.png)');
    expect(outer.html).toBe('<p><img src="https://images.example.com/outer.png" alt="Outer " loading="lazy" decoding="async"></p>');
    expect(outer.warnings).toEqual([]);
    // Two deep, the middle one dropped with the inner; the outer, without alt text of its own, is still named.
    expect(md('![![![](https://i.example/a.png)](https://i.example/b.png)](https://i.example/c.png)').warnings).toEqual([
      { code: 'missing-alt', message: 'Image 3 (https://i.example/c.png) has no alt text; describe it.', body: true },
    ]);
    // An opener that never closes leaves the inner image shown, and warned about.
    const open = md('![Outer ![](https://images.example.com/inner.png) and more');
    expect(open.html).toContain('<img src="https://images.example.com/inner.png" alt=""');
    expect(open.warnings).toEqual([
      { code: 'missing-alt', message: 'Image 1 (https://images.example.com/inner.png) has no alt text; describe it.', body: true },
    ]);
  });
});

/** Markdown pieces a body is made of, images of every kind among them. */
const FRAGMENTS = [
  '![a](asset:img-1)', '![b [c] d](asset:img-2)', '![e](<asset:img-3>)', '![f](asset\\:img-4)', '![g](asset:img\\_5)',
  '`![h](asset:img-6)`', '```\n![i](asset:img-7)\n```\n', '[j](asset:img-8)', '![k](asset:img 9)', '![l](asset:img-10 "t")',
  '![', '](asset:img-11)', '\\', '`', '[', ']', '(', ')', '!', '\n\n', '\n', '> ', '- ', '1. ', '# ', '*', '**', '_', ' ', 'text',
  'asset:img-12', '<', '>', '"', '![m](https://example.com/a.png)', '![n]( asset:img-13 )', '![o](asset:img-14\n"title")',
  '![p](< asset:img-15>)', '![q](<asset:img-16 >)',
];

/** A deterministic pseudo-random body of `length` fragments. */
function randomBody(seed: number, length: number): string {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length }, () => FRAGMENTS[Math.floor(next() * FRAGMENTS.length)]).join('');
}

describe('markdownImageUrls', () => {
  it('lists every image destination as written, but none in code', () => {
    const body = '![a](images/a.png) `![b](b.png)`\n\n```\n![c](c.png)\n```\n\n![d](<https://x.example/d.png>) ![e](asset:e)';
    expect(markdownImageUrls(body)).toEqual(['images/a.png', 'https://x.example/d.png', 'asset:e']);
  });
});

describe('markdownAssetIdsResolved', () => {
  const isSubset = (body: string) => {
    const superset = new Set(markdownAssetIds(body));
    return markdownAssetIdsResolved(body).every((id) => superset.has(id));
  };

  it('lists the asset images the renderer asks for, in order, once each', () => {
    expect(markdownAssetIdsResolved('![a](asset:x) `![b](asset:y)` ![c](asset:z) ![d](asset:x)')).toEqual(['x', 'z']);
  });

  it('is a subset of document markdownAssetIds over the fixture bodies', () => {
    const dirs = ['../../../testdata/documents/valid/', '../../publisher/src/test/golden/'];
    const bodies = dirs.flatMap((dir) => {
      const url = new URL(dir, import.meta.url);
      return readdirSync(url).filter((file) => file.endsWith('.json')).flatMap((file) => {
        const doc = JSON.parse(readFileSync(new URL(file, url), 'utf8')) as Partial<SiteDocument>;
        return [...(doc.content?.posts ?? []), ...(doc.content?.projects ?? [])].map((item) => item.body);
      });
    });
    expect(bodies.some((body) => markdownAssetIdsResolved(body).length > 0)).toBe(true);
    for (const body of bodies) expect(isSubset(body), body).toBe(true);
  });

  it('is a subset of document markdownAssetIds over 500 random bodies', () => {
    let resolved = 0;
    for (let seed = 1; seed <= 500; seed += 1) {
      const body = randomBody(seed, 40);
      resolved += markdownAssetIdsResolved(body).length;
      expect(isSubset(body), body).toBe(true);
    }
    expect(resolved).toBeGreaterThan(500);
  });
});

const post = (coverImage: ContentItem['coverImage'], extra: Partial<ContentItem> = {}): ContentItem => ({
  id: 'p', route: '/blog/p', title: 'Ferns', body: '', publishedAt: '2024-05-01T10:00:00Z', ...(coverImage ? { coverImage } : {}), ...extra,
});
const blog = (item: ContentItem) =>
  makeDoc([], { assets, content: { posts: [item], projects: [], postsListing: { route: '/blog', title: 'Blog' } } });

describe('covers', () => {
  it('show an asset as a picture, with the class on the img', () => {
    const { html, warnings } = renderContentItem(blog(post({ assetId: 'img-fern', alt: 'A fern' })), 'posts', 'p', { assetPath: '/assets' });
    expect(html).toContain('<picture class="pb-picture"><source type="image/avif" srcset="/assets/fern-320w.0123456789ab.avif 320w');
    expect(html).toContain(`<img class="pb-cover" src="/assets/fern-640w.0123456789ab.jpg" srcset="/assets/fern-320w.0123456789ab.jpg 320w, /assets/fern-640w.0123456789ab.jpg 640w" ${SIZES} width="640" height="320" alt="A fern"`);
    expect(warnings).toEqual([]);
  });

  it('show an address as before', () => {
    const { html } = renderContentItem(blog(post({ url: 'https://images.example.com/a.jpg', alt: 'A' })), 'posts', 'p');
    expect(html).toContain('<img class="pb-cover" src="https://images.example.com/a.jpg" alt="A" loading="lazy" decoding="async">');
  });

  it('give a decorative cover an empty alt, and warn about a cover without alt only on its own page', () => {
    const decorative = renderContentItem(blog(post({ assetId: 'img-plain', alt: 'Ignored', decorative: true })), 'posts', 'p');
    expect(decorative.html).toContain('alt=""');
    expect(decorative.warnings).toEqual([]);
    const bare = blog(post({ assetId: 'img-plain', alt: '' }));
    expect(renderContentItem(bare, 'posts', 'p').warnings).toEqual([
      { code: 'missing-alt', message: 'The cover image of "Ferns" has no alt text; describe it, or mark it decorative.' },
    ]);
    expect(renderContentListing(bare, 'posts').warnings).toEqual([]);
  });

  it('warn about a missing asset or one that is not an image', () => {
    expect(renderContentItem(blog(post({ assetId: 'gone', alt: 'A' })), 'posts', 'p').warnings).toEqual([
      { code: 'missing-asset', message: 'The cover image of "Ferns" was left out: the site has no asset "gone".' },
    ]);
    expect(renderContentItem(blog(post({ assetId: 'chair', alt: 'A' })), 'posts', 'p').warnings.map((w) => w.code)).toEqual(['invalid-url']);
  });

  it('pass body warnings on with the post named', () => {
    const { html, warnings } = renderContentItem(blog(post(undefined, { body: '![](asset:img-fern)' })), 'posts', 'p');
    expect(html).toContain('<div class="pb-body">\n<p><picture class="pb-picture">');
    expect(warnings).toEqual([{ code: 'missing-alt', message: '"Ferns": Image 1 (asset:img-fern) has no alt text; describe it.', body: true }]);
  });
});

describe('missing-alt on image elements', () => {
  const image = (properties: Record<string, unknown>) => node('i', 'image', 'home', { properties: { assetId: 'img-fern', ...properties } });

  it('warns about an image without alt text, unless it is decorative', () => {
    const missing = { code: 'missing-alt', message: 'Image has no alt text; describe it, or mark it decorative.', nodeId: 'i' };
    expect(renderPage(makeDoc([image({ alt: '' })], { assets }), 'home').warnings).toEqual([missing]);
    expect(renderPage(makeDoc([image({ alt: '  ' })], { assets }), 'home').warnings).toEqual([missing]);
    expect(renderPage(makeDoc([image({ alt: 'A fern' })], { assets }), 'home').warnings).toEqual([]);
    expect(renderPage(makeDoc([image({ alt: '', decorative: true })], { assets }), 'home').warnings).toEqual([]);
    // Nothing to show, nothing to describe.
    expect(renderPage(makeDoc([node('e', 'image', 'home', { properties: { alt: '' } })]), 'home').warnings).toEqual([]);
  });

  it('gives a decorative image an empty alt whatever its alt says', () => {
    const { html } = renderPage(makeDoc([image({ alt: 'A fern', decorative: true })], { assets }), 'home');
    expect(html).toContain('alt=""');
    expect(html).not.toContain('A fern');
  });

  it('warns once, as the site’s, about an image in the header', () => {
    const doc = makeDoc([node('card', 'container', null), node('logo', 'image', 'card', { properties: { assetId: 'img-plain', alt: '' } })], {
      assets,
      site: { header: { component: 'card' } },
    });
    expect(renderPage(doc, 'home').warnings).toEqual([
      { code: 'missing-alt', message: 'Image has no alt text; describe it, or mark it decorative.', nodeId: 'logo', site: true },
    ]);
  });
});
