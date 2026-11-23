import type { AssetRef, AssetVariant } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { assetFiles, pictureSources } from './assets.js';
import { renderPage } from './render.js';
import { makeDoc, node } from './test/fixtures.js';

const BASE = 'https://assets.example.com/files';

function variant(width: number, ext: 'avif' | 'webp' | 'jpg' | 'png', hash = 'abcdef012345'): AssetVariant {
  const type = ({ avif: 'image/avif', webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' } as const)[ext];
  const file = `hero-${width}w.${hash}.${ext}`;
  return { url: `${BASE}/${file}`, file, mimeType: type, width, height: width / 2, bytes: width * 10 };
}

/** A processed photo, as the asset pipeline writes it: 320 and 640 px wide, AVIF, WebP and JPEG. */
const hero: AssetRef = {
  id: 'img-0123456789abcdef',
  type: 'image',
  url: `${BASE}/hero-640w.abcdef012345.jpg`,
  hash: 'sha256:00',
  mimeType: 'image/jpeg',
  width: 1000,
  height: 500,
  variants: [variant(640, 'avif'), variant(320, 'avif'), variant(320, 'webp'), variant(640, 'webp'), variant(320, 'jpg'), variant(640, 'jpg')],
};

const page = (asset: AssetRef, extra: Parameters<typeof node>[3] = {}, options = {}) =>
  renderPage(
    makeDoc([node('i', 'image', 'home', { properties: { assetId: asset.id, alt: 'A hero' }, ...extra })], { assets: { [asset.id]: asset } }),
    'home',
    options,
  );

describe('responsive images', () => {
  it('renders a processed image as a <picture> with a srcset per format, best format first', () => {
    const { html, warnings } = page(hero);
    expect(warnings).toEqual([]);
    expect(html).toContain(
      '<picture class="pb-picture">' +
        `<source type="image/avif" srcset="${BASE}/hero-320w.abcdef012345.avif 320w, ${BASE}/hero-640w.abcdef012345.avif 640w" sizes="100vw">` +
        `<source type="image/webp" srcset="${BASE}/hero-320w.abcdef012345.webp 320w, ${BASE}/hero-640w.abcdef012345.webp 640w" sizes="100vw">` +
        `<img data-node-id="i" class="pb-node pb-image" src="${BASE}/hero-640w.abcdef012345.jpg" ` +
        `srcset="${BASE}/hero-320w.abcdef012345.jpg 320w, ${BASE}/hero-640w.abcdef012345.jpg 640w" sizes="100vw" ` +
        'width="640" height="320" alt="A hero" loading="lazy" decoding="async">' +
        '</picture>',
    );
  });

  it('keeps the <img> the laid-out box', () => {
    expect(page(hero).css).toContain(':where(.pb-picture) { display: contents; }');
  });

  it('sizes the image from its layout at each breakpoint', () => {
    const layout = [
      { breakpoint: 'base', x: 0, y: 0, width: 300, height: 150 },
      { breakpoint: 'lg', x: 0, y: 0, width: 480.5, height: 240 },
      { breakpoint: 'md', x: 0, y: 0, width: 400, height: 200 },
    ];
    const { html } = page(hero, { layout });
    expect(html).toContain('sizes="(min-width: 1024px) 480.5px, (min-width: 768px) 400px, 300px"');
    // Without a rect at the smallest widths, it may fill the viewport there.
    expect(page(hero, { layout: [layout[2]!] }).html).toContain('sizes="(min-width: 768px) 400px, 100vw"');
  });

  it('links the bundled copies under the asset path and the base path', () => {
    const { html } = page(hero, {}, { assetPath: '/assets', basePath: '/blog' });
    expect(html).toContain('srcset="/blog/assets/hero-320w.abcdef012345.avif 320w, /blog/assets/hero-640w.abcdef012345.avif 640w"');
    expect(html).toContain('src="/blog/assets/hero-640w.abcdef012345.jpg"');
    expect(html).not.toContain(BASE);
  });

  it('falls back to PNG for an image with transparency', () => {
    const logo: AssetRef = { ...hero, mimeType: 'image/png', url: `${BASE}/hero-640w.abcdef012345.png`, variants: [variant(640, 'webp'), variant(640, 'png')] };
    const { html } = page(logo);
    expect(html).toContain('<source type="image/webp"');
    expect(html).not.toContain('image/avif');
    expect(html).toContain(`src="${BASE}/hero-640w.abcdef012345.png"`);
  });

  it('renders an asset without variants as a plain <img>, as before', () => {
    const plain: AssetRef = { id: 'p', type: 'image', url: 'https://cdn.example.com/a.jpg' };
    const { html } = page(plain);
    expect(html).toContain('<img data-node-id="i" class="pb-node pb-image" src="https://cdn.example.com/a.jpg" alt="A hero"');
    expect(html).not.toContain('<picture');
    expect(html).not.toContain('srcset');
  });

  it('leaves out malformed or unsafe variants instead of rendering them', () => {
    const messy = {
      ...hero,
      variants: [
        variant(320, 'jpg'),
        { ...variant(640, 'jpg'), url: 'javascript:alert(1)' },
        { ...variant(960, 'jpg'), url: `${BASE}/a,b 960w.jpg` },
        { ...variant(1280, 'jpg'), width: 0 },
        'not a variant',
      ],
    } as unknown as AssetRef;
    const { html } = page(messy);
    expect(html).toContain(`srcset="${BASE}/hero-320w.abcdef012345.jpg 320w" sizes="100vw"`);
    expect(html).not.toContain('javascript');
    expect(html).not.toContain('a,b');
  });

  it('uses the asset URL for the <img> when there are only modern formats', () => {
    const modern: AssetRef = { ...hero, variants: [variant(640, 'avif')] };
    const picture = pictureSources(modern, '', undefined);
    expect(picture).toEqual({
      src: hero.url,
      width: 640,
      height: 320,
      sources: [{ type: 'image/avif', srcset: `${BASE}/hero-640w.abcdef012345.avif 640w` }],
    });
  });

  it('escapes everything it takes from the asset', () => {
    const tricky = { ...hero, variants: [{ ...variant(320, 'jpg'), url: `${BASE}/x.jpg?a="><script>` }] } as AssetRef;
    expect(page(tricky).html).not.toContain('"><script>');
  });

  it('lists the files to bundle once each, skipping invalid names', () => {
    const files = assetFiles({ ...hero, variants: [...hero.variants!, variant(320, 'jpg'), { ...variant(10, 'jpg'), file: '../x.jpg' }] });
    expect(files.map((file) => file.file)).toEqual([
      'hero-640w.abcdef012345.avif', 'hero-320w.abcdef012345.avif', 'hero-320w.abcdef012345.webp',
      'hero-640w.abcdef012345.webp', 'hero-320w.abcdef012345.jpg', 'hero-640w.abcdef012345.jpg',
    ]);
  });

  it('keeps a variant\'s full SHA-256 only when it is well formed and agrees with its file name', () => {
    const sha256 = 'abcdef012345' + '6'.repeat(52);
    const files = assetFiles({
      ...hero,
      variants: [
        { ...variant(320, 'avif'), sha256 },
        { ...variant(640, 'avif'), sha256: '0'.repeat(64) },
        { ...variant(320, 'webp'), sha256: sha256.toUpperCase() },
        { ...variant(640, 'webp'), sha256: 42 } as unknown as AssetVariant,
        variant(320, 'jpg'),
      ],
    });
    expect(files.map((file) => file.sha256)).toEqual([sha256, undefined, undefined, undefined, undefined]);
    // A bad hash costs only the hash: the variant is still rendered and bundled.
    expect(files).toHaveLength(5);
  });

  it('rejects an asset path that is not a folder path', () => {
    expect(() => page(hero, {}, { assetPath: 'https://x.example' })).toThrow(TypeError);
    expect(() => page(hero, {}, { assetPath: '/' })).toThrow(TypeError);
  });
});
