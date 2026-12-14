import type { AssetRef, AssetVariant, ContentItem, SiteDocument } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { publishSite, type PublishOptions, type PublishResult } from './index.js';
import { makeDoc } from './test/fixtures.js';

function variant(name: string, width: number, ext: 'avif' | 'jpg' | 'png', base: string): AssetVariant {
  const mimeType = ({ avif: 'image/avif', jpg: 'image/jpeg', png: 'image/png' } as const)[ext];
  const file = `${name}-${width}w.0123456789ab.${ext}`;
  return { url: `${base}/${file}`, file, mimeType, width, height: width, bytes: width * 100 };
}

function image(name: string, base = 'https://assets.example.com/files'): AssetRef {
  const variants = [variant(name, 640, 'avif', base), variant(name, 640, 'jpg', base), variant(name, 1280, 'jpg', base)];
  return { id: `img-${name}`, type: 'image', url: variants[2]!.url, variants };
}

const post = (id: string, extra: Partial<ContentItem>): ContentItem => ({
  id,
  route: `/blog/${id}`,
  title: id,
  body: '',
  publishedAt: '2024-05-01T10:00:00Z',
  ...extra,
});

/** A site that uses an asset in each place outside the node tree, and one only a draft uses. */
function sharingSite(base?: string): SiteDocument {
  const names = ['body', 'cover', 'icon', 'share', 'page', 'draft', 'unused'];
  return {
    ...makeDoc({ home: '/', about: '/about' }),
    pages: { home: { id: 'home', route: '/', title: 'Home', image: 'img-page' }, about: { id: 'about', route: '/about', title: 'About' } },
    assets: Object.fromEntries(names.map((name) => [`img-${name}`, image(name, base)])),
    content: {
      posts: [
        post('hello', { body: 'Look: ![A body image](asset:img-body)', coverImage: { assetId: 'img-cover', alt: 'A cover' } }),
        post('draft', { body: '![Draft](asset:img-draft)', publishedAt: null }),
      ],
      projects: [],
      postsListing: { route: '/blog', title: 'Blog' },
    },
    site: { name: 'Studio', favicon: 'img-icon', image: 'img-share' },
  };
}

const NOW = '2025-01-01T00:00:00Z';
const publish = (doc: SiteDocument, options: PublishOptions = {}): PublishResult => publishSite(doc, { now: NOW, ...options });
const file = (result: PublishResult, path: string) => String(result.files.find((candidate) => candidate.path === path)?.content ?? '');

describe('assets outside the node tree', () => {
  it('bundles the body, cover, icon and share images of what is published, and not a draft’s', () => {
    const result = publish(sharingSite(), { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect([...new Set(result.assets.map((asset) => asset.assetId))].sort()).toEqual(['img-body', 'img-cover', 'img-icon', 'img-page', 'img-share']);
    const article = file(result, 'blog/hello/index.html');
    expect(article).toContain('src="/assets/body-1280w.0123456789ab.jpg"');
    expect(article).toContain('<img class="pb-cover" src="/assets/cover-1280w.0123456789ab.jpg"');
    expect(article).toContain('<link rel="icon" type="image/jpeg" sizes="640x640" href="/assets/icon-640w.0123456789ab.jpg">');
  });

  it('warns about a body image that is missing, once for the post', () => {
    const doc = sharingSite();
    doc.content!.posts[0]!.body = '![Gone](asset:img-gone)';
    expect(publish(doc).warnings.filter((warning) => warning.code === 'missing-asset')).toEqual([
      { code: 'missing-asset', message: '"hello": The image "asset:img-gone" was left out: the site has no such asset.', collection: 'posts', contentId: 'hello' },
    ]);
  });
});

describe('canonical addresses', () => {
  it('are each page’s address in the sitemap, on every page but the 404 page', () => {
    const doc = sharingSite();
    doc.pages['missing'] = { id: 'missing', route: '/404', title: 'Not found' };
    const result = publish(doc, { siteUrl: 'https://example.com/site' });
    const locs = [...file(result, 'sitemap.xml').matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]);
    const canonicals = result.pages.flatMap((page) => {
      const found = /<link rel="canonical" href="([^"]*)">/.exec(file(result, page.path));
      return found ? [found[1]] : [];
    });
    expect(canonicals.length).toBe(result.pages.length - 1);
    expect(canonicals.sort()).toEqual(locs.sort());
    expect(file(result, '404.html')).not.toContain('og:');
  });

  it('are left out, with Open Graph, when the site address is not known', () => {
    const result = publish(sharingSite());
    expect(result.files.some((candidate) => String(candidate.content).includes('og:'))).toBe(false);
  });
});

describe('the feed', () => {
  it('gives an asset cover an enclosure: the share-sized file at its bundled or public address', () => {
    const bundled = file(publish(sharingSite(), { siteUrl: 'https://example.com', bundleAssets: true }), 'feed.xml');
    expect(bundled).toContain('<enclosure url="https://example.com/assets/cover-1280w.0123456789ab.jpg" length="128000" type="image/jpeg"/>');
    const linked = file(publish(sharingSite(), { siteUrl: 'https://example.com' }), 'feed.xml');
    expect(linked).toContain('<enclosure url="https://assets.example.com/files/cover-1280w.0123456789ab.jpg" length="128000" type="image/jpeg"/>');
    const local = file(publish(sharingSite('http://127.0.0.1:8787/files'), { siteUrl: 'https://example.com' }), 'feed.xml');
    expect(local).not.toContain('<enclosure');
  });
});

describe('share-image-not-public', () => {
  const codes = (result: PublishResult) => result.warnings.filter((warning) => warning.code === 'share-image-not-public').map((warning) => warning.assetId);

  it('is raised for each share image only this computer serves, when the site address is known and nothing is bundled', () => {
    const local = sharingSite('http://127.0.0.1:8787/files');
    expect(codes(publish(local, { siteUrl: 'https://example.com' }))).toEqual(['img-cover', 'img-page', 'img-share']);
    expect(codes(publish(local, { siteUrl: 'https://example.com', bundleAssets: true }))).toEqual([]);
    expect(codes(publish(local))).toEqual([]);
    expect(codes(publish(sharingSite(), { siteUrl: 'https://example.com' }))).toEqual([]);
  });
});
