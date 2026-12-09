import { describe, expect, it } from 'vitest';
import type { AssetRef, Page, SiteDocument } from '@portfolio-blog/schema-ts';
import { publishSite } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const logo: AssetRef = {
  id: 'img-logo',
  type: 'image',
  url: 'https://assets.example.com/files/logo-64w.0123456789ab.png',
  variants: [{ url: 'https://assets.example.com/files/logo-64w.0123456789ab.png', file: 'logo-64w.0123456789ab.png', mimeType: 'image/png', width: 64, height: 64 }],
};

/** A site whose header is a component with a logo image, and whose pages have the given layouts. */
function siteDoc(layouts: Record<string, Page['layout']>, content = false): SiteDocument {
  const doc = makeDoc(Object.fromEntries(Object.keys(layouts).map((id) => [id, id === 'home' ? '/' : `/${id}`])), [
    node('brand', 'container', null, { properties: { label: 'Brand' } }),
    node('brandLogo', 'image', 'brand', { properties: { assetId: 'img-logo', alt: 'Studio' } }),
  ]);
  for (const [id, layout] of Object.entries(layouts)) if (layout) doc.pages[id]!.layout = layout;
  return {
    ...doc,
    assets: { 'img-logo': logo },
    site: { name: 'Studio', nav: [{ label: 'Home', page: 'home' }], header: { component: 'brand' }, footer: { text: '© Studio' } },
    ...(content
      ? { content: { posts: [{ id: 'p', route: '/blog/p', title: 'P', body: 'x', tags: ['t'], publishedAt: '2024-01-01T00:00:00Z' }], projects: [], postsListing: { route: '/blog', title: 'Blog' } } }
      : {}),
  };
}

const html = (result: ReturnType<typeof publishSite>, path: string) => result.files.find((file) => file.path === path)?.content as string;

describe('publishing the site header and footer', () => {
  it('bundles the images of a header component', () => {
    const result = publishSite(siteDoc({ home: undefined }), { bundleAssets: true });
    expect(result.assets.map((asset) => asset.path)).toEqual(['assets/logo-64w.0123456789ab.png']);
    expect(html(result, 'index.html')).toContain('src="/assets/logo-64w.0123456789ab.png"');
  });

  it('bundles the images of the component a header component\'s root is an instance of', () => {
    const doc = siteDoc({ home: undefined });
    doc.nodes.alias = node('alias', 'component', null, { properties: { component: 'brand' } });
    doc.site = { ...doc.site, header: { component: 'alias' } };
    const result = publishSite(doc, { bundleAssets: true });
    expect(html(result, 'index.html')).toContain('src="/assets/logo-64w.0123456789ab.png"');
    expect(result.assets.map((asset) => asset.path)).toEqual(['assets/logo-64w.0123456789ab.png']);
    // One that is an instance of itself is entered once.
    doc.nodes.loop = node('loop', 'component', null, { properties: { component: 'loop' } });
    expect(publishSite({ ...doc, site: { ...doc.site, header: { component: 'loop' } } }, { bundleAssets: true }).assets).toEqual([]);
  });

  it('does not bundle them when every page is bare and there is no content', () => {
    expect(publishSite(siteDoc({ home: 'bare', about: 'bare' }), { bundleAssets: true }).assets).toEqual([]);
    expect(publishSite(siteDoc({ home: 'bare' }, true), { bundleAssets: true }).assets).toHaveLength(1);
  });

  it('puts the header and footer on every kind of page but a bare one', () => {
    const result = publishSite(siteDoc({ home: undefined, landing: 'bare' }, true), { now: '2025-01-01T00:00:00Z' });
    expect(result.ok).toBe(true);
    const paths = ['index.html', 'blog/index.html', 'blog/p/index.html', 'blog/tags/index.html', 'blog/tags/t/index.html'];
    for (const path of paths) {
      expect(html(result, path)).toContain('<header class="pb-site-header" data-site-region="header"><div data-node-id="brand"');
      expect(html(result, path)).toContain('<p class="pb-site-note">© Studio</p>');
    }
    expect(html(result, 'landing/index.html')).not.toContain('pb-site-');
  });

  it('reports a problem with the site navigation once, not for every page', () => {
    const doc = siteDoc({ home: undefined, about: undefined, work: undefined }, true);
    doc.site = { ...doc.site, nav: [{ label: 'Gone', page: 'gone' }], header: {}, footer: { nav: true } };
    doc.nodes.menu = { id: 'menu', type: 'nav', parentId: 'home', order: 0, properties: {} };
    const result = publishSite(doc, { now: '2025-01-01T00:00:00Z' });
    const message = 'Navigation link "Gone" goes to page "gone", which does not exist; it was left out.';
    // Once from the page's own navigation element (rendered first, in the page's body), once from the header and footer.
    expect(result.warnings.filter((warning) => warning.message === message)).toEqual([
      { code: 'missing-page', message, nodeId: 'menu' },
      { code: 'missing-page', message },
    ]);
    expect(result.warnings.some((warning) => 'site' in warning)).toBe(false);
  });
});
