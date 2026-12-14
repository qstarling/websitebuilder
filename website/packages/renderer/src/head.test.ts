import type { AssetRef, AssetVariant, ContentItem, SiteDocument } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { renderContentItemDocument, renderContentListingDocument, renderTagIndexDocument, renderTagPageDocument } from './content-document.js';
import { shareVariant, titleWithSite } from './head.js';
import { renderHtmlDocument } from './page.js';
import type { HtmlDocumentOptions } from './render.js';
import { makeDoc } from './test/fixtures.js';

const BASE = 'https://assets.example.com/files';

function variant(name: string, width: number, ext: 'avif' | 'webp' | 'jpg' | 'png', base = BASE): AssetVariant {
  const mimeType = ({ avif: 'image/avif', webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' } as const)[ext];
  const file = `${name}-${width}w.0123456789ab.${ext}`;
  return { url: `${base}/${file}`, file, mimeType, width, height: width / 2, bytes: width };
}

const image = (id: string, variants: AssetVariant[]): AssetRef => ({ id, type: 'image', url: variants[0]?.url ?? `${BASE}/${id}.jpg`, variants });

const hero = image('hero', [variant('hero', 640, 'jpg'), variant('hero', 1600, 'jpg'), variant('hero', 1280, 'jpg'), variant('hero', 1280, 'avif')]);
const icon = image('icon', [16, 64, 192, 512].map((width) => ({ ...variant('icon', width, 'png'), height: width })));

const SITE = 'https://example.com/blog';
const at = (route: string): HtmlDocumentOptions => ({ siteUrl: SITE, canonical: `${SITE}${route}`, basePath: '/blog' });

const post: ContentItem = {
  id: 'ferns',
  route: '/notes/ferns',
  title: 'Ferns',
  excerpt: 'Fronds unroll.',
  body: '',
  publishedAt: '2024-05-01T10:00:00+02:00',
  tags: ['Green'],
  coverImage: { assetId: 'hero', alt: 'A fern' },
};

function siteDoc(site: SiteDocument['site'] = { name: 'Studio' }, extra: Partial<SiteDocument> = {}): SiteDocument {
  return makeDoc([], {
    pages: { home: { id: 'home', route: '/', title: 'Home', description: 'Welcome.' } },
    assets: { hero, icon },
    content: { posts: [post], projects: [], postsListing: { route: '/notes', title: 'Notes', description: 'Things.' } },
    site,
    ...extra,
  });
}

/** The head of a published page, from the title to the style. */
const head = (html: string) => html.slice(html.indexOf('<title>'), html.indexOf('<style>'));

describe('the head without the site address', () => {
  it('has the icon links and nothing else new', () => {
    const doc = siteDoc({ favicon: 'icon' });
    expect(head(renderHtmlDocument(doc, 'home', { basePath: '/blog' }).html)).toBe(
      '<title>Home</title>\n<meta name="description" content="Welcome.">' +
        `\n<link rel="icon" type="image/png" sizes="64x64" href="${BASE}/icon-64w.0123456789ab.png">` +
        `\n<link rel="apple-touch-icon" href="${BASE}/icon-192w.0123456789ab.png">\n`,
    );
    // A bundled icon is linked from the site, with the base path.
    expect(renderHtmlDocument(doc, 'home', { basePath: '/blog', assetPath: '/assets' }).html).toContain(
      '<link rel="icon" type="image/png" sizes="64x64" href="/blog/assets/icon-64w.0123456789ab.png">',
    );
    // Without a large enough variant there is no touch icon; without one of 32 px, no icon.
    const small = siteDoc({ favicon: 'small' }, { assets: { small: image('small', [{ ...variant('small', 48, 'png'), height: 48 }]) } });
    expect(head(renderHtmlDocument(small, 'home').html)).not.toContain('apple-touch-icon');
    const tiny = siteDoc({ favicon: 'tiny' }, { assets: { tiny: image('tiny', [{ ...variant('tiny', 16, 'png'), height: 16 }]) } });
    expect(head(renderHtmlDocument(tiny, 'home').html)).not.toContain('rel="icon"');
  });

  it('has no share lines, even with a canonical address alone', () => {
    const html = renderHtmlDocument(siteDoc(), 'home', { canonical: `${SITE}/` }).html;
    expect(html).not.toContain('og:');
    expect(html).not.toContain('canonical');
  });
});

describe('the share lines', () => {
  it('describe a page exactly', () => {
    const doc = siteDoc({ name: 'Studio', image: 'hero', favicon: 'icon' });
    expect(head(renderHtmlDocument(doc, 'home', at('/')).html)).toBe(
      '<title>Home · Studio</title>\n<meta name="description" content="Welcome.">' +
        `\n<link rel="icon" type="image/png" sizes="64x64" href="${BASE}/icon-64w.0123456789ab.png">` +
        `\n<link rel="apple-touch-icon" href="${BASE}/icon-192w.0123456789ab.png">` +
        `\n<link rel="canonical" href="${SITE}/">` +
        '\n<meta property="og:type" content="website">' +
        '\n<meta property="og:title" content="Home">' +
        '\n<meta property="og:description" content="Welcome.">' +
        `\n<meta property="og:url" content="${SITE}/">` +
        '\n<meta property="og:site_name" content="Studio">' +
        `\n<meta property="og:image" content="${BASE}/hero-1280w.0123456789ab.jpg">` +
        '\n<meta property="og:image:width" content="1280">' +
        '\n<meta property="og:image:height" content="640">' +
        '\n<meta name="twitter:card" content="summary_large_image">\n',
    );
  });

  it('describe a post exactly, with its cover and publication time', () => {
    const html = renderContentItemDocument(siteDoc(), 'posts', 'ferns', at('/notes/ferns')).html;
    expect(head(html)).toBe(
      '<title>Ferns · Studio</title>\n<meta name="description" content="Fronds unroll.">' +
        `\n<link rel="canonical" href="${SITE}/notes/ferns">` +
        '\n<meta property="og:type" content="article">' +
        '\n<meta property="og:title" content="Ferns">' +
        '\n<meta property="og:description" content="Fronds unroll.">' +
        `\n<meta property="og:url" content="${SITE}/notes/ferns">` +
        '\n<meta property="og:site_name" content="Studio">' +
        `\n<meta property="og:image" content="${BASE}/hero-1280w.0123456789ab.jpg">` +
        '\n<meta property="og:image:width" content="1280">' +
        '\n<meta property="og:image:height" content="640">' +
        '\n<meta property="og:image:alt" content="A fern">' +
        '\n<meta property="article:published_time" content="2024-05-01T08:00:00.000Z">' +
        '\n<meta name="twitter:card" content="summary_large_image">\n',
    );
  });

  it('describe a listing and a tag page exactly', () => {
    expect(head(renderContentListingDocument(siteDoc(), 'posts', at('/notes')).html)).toBe(
      '<title>Notes · Studio</title>\n<meta name="description" content="Things.">' +
        `\n<link rel="canonical" href="${SITE}/notes">` +
        '\n<meta property="og:type" content="website">' +
        '\n<meta property="og:title" content="Notes">' +
        '\n<meta property="og:description" content="Things.">' +
        `\n<meta property="og:url" content="${SITE}/notes">` +
        '\n<meta property="og:site_name" content="Studio">' +
        '\n<meta name="twitter:card" content="summary">\n',
    );
    expect(head(renderTagPageDocument(siteDoc({}), 'posts', 'green', at('/notes/tags/green')).html)).toBe(
      '<title>Posts tagged “Green”</title>' +
        `\n<link rel="canonical" href="${SITE}/notes/tags/green">` +
        '\n<meta property="og:type" content="website">' +
        '\n<meta property="og:title" content="Posts tagged “Green”">' +
        `\n<meta property="og:url" content="${SITE}/notes/tags/green">` +
        '\n<meta name="twitter:card" content="summary">\n',
    );
    expect(renderTagIndexDocument(siteDoc(), 'posts', at('/notes/tags')).html).toContain('<title>Tags · Notes · Studio</title>');
  });

  it('escape quotes and angle brackets in every value', () => {
    const doc = siteDoc({ name: 'A "quoted" <site>', description: 'x' }, { pages: { home: { id: 'home', route: '/', title: 'Fish & "chips" <b>' } } });
    const html = head(renderHtmlDocument(doc, 'home', { siteUrl: SITE, canonical: `${SITE}/"><script>` }).html);
    expect(html).toContain('<title>Fish &amp; &quot;chips&quot; &lt;b&gt; · A &quot;quoted&quot; &lt;site&gt;</title>');
    expect(html).toContain('<meta property="og:title" content="Fish &amp; &quot;chips&quot; &lt;b&gt;">');
    expect(html).toContain('<meta property="og:site_name" content="A &quot;quoted&quot; &lt;site&gt;">');
    expect(html).toContain(`<link rel="canonical" href="${SITE}/&quot;&gt;&lt;script&gt;">`);
    expect(html).not.toMatch(/<script|<b>/i);
  });
});

describe('the share image', () => {
  const ogImageOf = (html: string) => /og:image" content="([^"]*)"/.exec(html)?.[1];
  const ogImage = (doc: SiteDocument, options: HtmlDocumentOptions = at('/')) => ogImageOf(renderHtmlDocument(doc, 'home', options).html);

  it('is the narrowest JPEG or PNG at least 1200 px wide, else the widest, and never AVIF or WebP', () => {
    expect(shareVariant(hero)?.width).toBe(1280);
    expect(shareVariant(image('small', [variant('s', 400, 'png'), variant('s', 800, 'png'), variant('s', 2000, 'avif')]))?.width).toBe(800);
    expect(shareVariant(image('modern', [variant('m', 1600, 'avif'), variant('m', 1600, 'webp')]))).toBeUndefined();
    const modern = siteDoc({ image: 'modern' }, { assets: { modern: image('modern', [variant('m', 1600, 'avif')]) } });
    expect(ogImage(modern)).toBeUndefined();
    expect(renderHtmlDocument(modern, 'home', at('/')).html).toContain('<meta name="twitter:card" content="summary">');
  });

  it('is the cover, then the page image, then the site image', () => {
    const other = image('other', [variant('other', 1200, 'png')]);
    const doc = siteDoc({ image: 'hero' }, {
      assets: { hero, other },
      pages: { home: { id: 'home', route: '/', title: 'Home', image: 'other' }, bare: { id: 'bare', route: '/bare', title: 'Bare' } },
    });
    expect(ogImage(doc)).toBe(`${BASE}/other-1200w.0123456789ab.png`);
    expect(ogImageOf(renderHtmlDocument(doc, 'bare', at('/bare')).html)).toBe(`${BASE}/hero-1280w.0123456789ab.jpg`);
    const withUrlCover = { ...post, coverImage: { url: 'https://images.example.com/c.jpg', alt: 'C', decorative: true } };
    const article = renderContentItemDocument(siteDoc({ image: 'hero' }, { content: { posts: [withUrlCover], projects: [] } }), 'posts', 'ferns', at('/f')).html;
    expect(article).toContain('<meta property="og:image" content="https://images.example.com/c.jpg">');
    expect(article).not.toContain('og:image:width');
    expect(article).not.toContain('og:image:alt');
    // A cover on this computer is passed over for the site's image.
    for (const url of ['http://localhost:8080/c.jpg', 'http://127.1/c.jpg', 'http://[0:0:0:0:0:0:0:1]/c.jpg']) {
      const localCover = { ...post, coverImage: { url, alt: 'C' } };
      const localArticle = renderContentItemDocument(siteDoc({ image: 'hero' }, { content: { posts: [localCover], projects: [] } }), 'posts', 'ferns', at('/f')).html;
      expect(ogImageOf(localArticle), url).toBe(`${BASE}/hero-1280w.0123456789ab.jpg`);
    }
  });

  it('is the bundled copy, the public pipeline file, or none for a file on this computer', () => {
    const doc = siteDoc({ image: 'hero' });
    expect(ogImage(doc, { ...at('/'), assetPath: '/assets' })).toBe(`${SITE}/assets/hero-1280w.0123456789ab.jpg`);
    expect(ogImage(doc)).toBe(`${BASE}/hero-1280w.0123456789ab.jpg`);
    const local = image('local', [variant('local', 1200, 'jpg', 'http://127.0.0.1:8787/files')]);
    expect(ogImage(siteDoc({ image: 'local' }, { assets: { local } }))).toBeUndefined();
    expect(ogImage(siteDoc({ image: 'local' }, { assets: { local } }), { ...at('/'), assetPath: '/assets' })).toBe(`${SITE}/assets/local-1200w.0123456789ab.jpg`);
  });
});

describe('the title and description', () => {
  it('put the site name after the title, unless it is the title or there is none', () => {
    expect(titleWithSite(siteDoc({ name: 'Studio' }), 'Home')).toBe('Home · Studio');
    expect(titleWithSite(siteDoc({ name: 'Studio' }), 'Studio')).toBe('Studio');
    expect(titleWithSite(siteDoc({ name: '  ' }), 'Home')).toBe('Home');
    expect(titleWithSite(siteDoc({}), 'Home')).toBe('Home');
  });

  it('fall back to the site description where the page has none', () => {
    const doc = siteDoc({ description: 'A studio.' }, { pages: { home: { id: 'home', route: '/', title: 'Home' } } });
    expect(renderHtmlDocument(doc, 'home').html).toContain('<meta name="description" content="A studio.">');
    expect(renderTagIndexDocument(doc, 'posts').html).toContain('<meta name="description" content="A studio.">');
    expect(renderContentItemDocument(doc, 'posts', 'ferns').html).toContain('<meta name="description" content="Fronds unroll.">');
  });
});
