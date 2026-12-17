import { describe, expect, it } from 'vitest';
import type { ContentItem, SiteDocument } from '@portfolio-blog/schema-ts';
import { publishSite } from './index.js';
import { makeDoc } from './test/fixtures.js';

const item = (id: string, extra: Partial<ContentItem> = {}): ContentItem => ({
  id,
  route: `/blog/${id}`,
  title: `Title ${id}`,
  body: `Body of **${id}**`,
  publishedAt: '2024-05-01T10:00:00Z',
  ...extra,
});

function blogDoc(content: Partial<NonNullable<SiteDocument['content']>> = {}): SiteDocument {
  return {
    ...makeDoc({ home: '/', about: '/about' }),
    content: {
      posts: [item('first', { publishedAt: '2024-01-01T00:00:00Z' }), item('second'), item('draft', { publishedAt: null })],
      projects: [item('brand', { route: '/work/brand' })],
      postsListing: { route: '/blog', title: 'Blog' },
      ...content,
    },
  };
}

const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);

describe('publishSite: posts and projects', () => {
  it('writes a page per published post and project and a listing page, and leaves drafts out', () => {
    const result = publishSite(blogDoc());
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual([
      '_headers',
      'about/index.html',
      'blog/first/index.html',
      'blog/index.html',
      'blog/second/index.html',
      'index.html',
      'work/brand/index.html',
    ]);
    expect(result.pages.filter((page) => page.kind !== 'page')).toEqual([
      { kind: 'listing', collection: 'posts', lastModified: '2024-05-01T10:00:00.000Z', route: '/blog', path: 'blog/index.html' },
      { kind: 'post', collection: 'posts', contentId: 'first', lastModified: '2024-01-01T00:00:00.000Z', route: '/blog/first', path: 'blog/first/index.html' },
      { kind: 'post', collection: 'posts', contentId: 'second', lastModified: '2024-05-01T10:00:00.000Z', route: '/blog/second', path: 'blog/second/index.html' },
      { kind: 'project', collection: 'projects', contentId: 'brand', lastModified: '2024-05-01T10:00:00.000Z', route: '/work/brand', path: 'work/brand/index.html' },
    ]);
  });

  it('renders the post body and links the listing to each post under the base path', () => {
    const result = publishSite(blogDoc(), { siteUrl: 'https://me.example/site' });
    const post = result.files.find((file) => file.path === 'blog/second/index.html')!.content as string;
    expect(post).toContain('<title>Title second</title>');
    expect(post).toContain('<strong>second</strong>');
    expect(post).toContain('<a href="/site/blog">← Blog</a>');
    const listing = result.files.find((file) => file.path === 'blog/index.html')!.content as string;
    expect(listing.indexOf('/site/blog/second')).toBeLessThan(listing.indexOf('/site/blog/first'));
    expect(listing).not.toContain('blog/draft');
  });

  it('adds posts, projects and listings to the sitemap with their dates', () => {
    const sitemap = publishSite(blogDoc(), { siteUrl: 'https://me.example' }).files.find((file) => file.path === 'sitemap.xml')!.content;
    expect(sitemap).toContain('<url><loc>https://me.example/blog/second</loc><lastmod>2024-05-01T10:00:00.000Z</lastmod></url>');
    expect(sitemap).toContain('<url><loc>https://me.example/blog</loc><lastmod>2024-05-01T10:00:00.000Z</lastmod></url>');
    expect(sitemap).toContain('<url><loc>https://me.example/work/brand</loc>');
    expect(sitemap).toContain('<url><loc>https://me.example/about</loc></url>');
    expect(sitemap).not.toContain('blog/draft');
  });

  it('publishes a listing with nothing published yet, without a lastmod', () => {
    const result = publishSite(blogDoc({ posts: [item('d', { publishedAt: null })] }));
    expect(result.pages.find((page) => page.kind === 'listing')).toEqual({ kind: 'listing', collection: 'posts', route: '/blog', path: 'blog/index.html' });
  });

  it('fails when a post takes the route of a page, blaming the post', () => {
    const result = publishSite(blogDoc({ posts: [item('clash', { route: '/About/' })] }));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'duplicate-route', contentId: 'clash', collection: 'posts' })]);
    expect(result.errors[0]?.message).toBe(
      'Page "about" and post "clash" both publish to About/index.html (routes are compared ignoring case and trailing slashes).',
    );
  });

  it('fails on a published post with an unusable route, but ignores the route of a draft', () => {
    const bad = publishSite(blogDoc({ posts: [item('bad', { route: '/blog/../etc' })] }));
    expect(codes(bad.errors)).toEqual(['invalid-route']);
    expect(bad.errors[0]?.message).toContain('Post "bad" cannot be published');
    expect(publishSite(blogDoc({ posts: [item('bad', { route: '/blog/../etc', publishedAt: null })] })).ok).toBe(true);
  });

  it('fails when the listing route is taken by a page', () => {
    const result = publishSite(blogDoc({ postsListing: { route: '/about', title: 'Blog' } }));
    expect(result.errors[0]?.message).toMatch(/^Page "about" and the posts listing both publish/);
  });

  it('reports a post whose route would need a file to be a folder', () => {
    const doc = blogDoc({ posts: [item('nested', { route: '/404.html/x' })] });
    doc.pages.missing = { id: 'missing', route: '/404', title: '404' };
    const result = publishSite(doc);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'path-conflict', contentId: 'nested' })]);
    expect(result.errors[0]?.message).toBe('404.html would be both the file for page "/404" and the folder for post "nested" ("/404.html/x") (404.html/x/index.html).');
  });

  it('passes on Markdown warnings with the post they came from', () => {
    const result = publishSite(blogDoc({ posts: [item('img', { body: '![local](/cat.png)' })] }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'invalid-url', contentId: 'img', collection: 'posts' })]);
  });

  it('publishes a site made only of posts', () => {
    const doc: SiteDocument = { ...makeDoc({}), content: { posts: [item('only')], projects: [], postsListing: { route: '/', title: 'Blog' } } };
    const result = publishSite(doc);
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual(['_headers', 'blog/only/index.html', 'index.html']);
    expect(codes(result.warnings)).toEqual([]);
  });
});

describe('publishSite: scheduled posts (L7)', () => {
  const NOW = '2024-06-01T00:00:00Z';
  const scheduledDoc = () => blogDoc({
    posts: [
      item('first', { publishedAt: '2024-01-01T00:00:00Z', tags: ['Rust'] }),
      item('later', { title: 'Later', publishedAt: '2024-07-01T09:00:00Z', tags: ['Rust', 'Soon'] }),
      item('exact', { publishedAt: NOW }),
    ],
  });

  it('leaves out posts dated after now, everywhere, and says when they will appear', () => {
    const result = publishSite(scheduledDoc(), { now: NOW, siteUrl: 'https://me.example' });
    expect(result.ok).toBe(true);
    const paths = result.files.map((file) => file.path);
    expect(paths).toContain('blog/first/index.html');
    // Dated exactly now counts as published.
    expect(paths).toContain('blog/exact/index.html');
    expect(paths).not.toContain('blog/later/index.html');
    // A tag only the scheduled post uses has no page yet.
    expect(paths).not.toContain('blog/tags/soon/index.html');
    expect(paths).toContain('blog/tags/rust/index.html');
    for (const file of result.files) {
      expect(file.content).not.toContain('/blog/later');
      expect(file.content).not.toContain('Soon');
    }
    expect(result.pages.some((page) => page.contentId === 'later')).toBe(false);
    expect(result.warnings.filter((warning) => warning.code === 'scheduled')).toEqual([
      expect.objectContaining({ collection: 'posts', contentId: 'later', message: expect.stringContaining('2024-07-01T09:00:00.000Z') }),
    ]);
  });

  it('publishes the post once its date has come', () => {
    const result = publishSite(scheduledDoc(), { now: new Date('2024-07-01T09:00:00Z') });
    expect(result.files.map((file) => file.path)).toContain('blog/later/index.html');
    expect(codes(result.warnings)).not.toContain('scheduled');
  });

  it('uses the current time when now is left out', () => {
    const result = publishSite(blogDoc({ posts: [item('far', { publishedAt: '2999-01-01T00:00:00Z' }), item('past')] }));
    expect(result.files.map((file) => file.path)).not.toContain('blog/far/index.html');
    expect(result.files.map((file) => file.path)).toContain('blog/past/index.html');
  });

  it('refuses a time it cannot read', () => {
    const result = publishSite(scheduledDoc(), { now: 'soon' });
    expect(result.ok).toBe(false);
    expect(codes(result.errors)).toEqual(['invalid-now']);
  });
});

describe('publishSite: tag pages', () => {
  const tagged = () => blogDoc({
    posts: [
      item('first', { publishedAt: '2024-01-01T00:00:00Z', tags: ['Rust'] }),
      item('second', { tags: ['rust', 'Web Dev'] }),
      item('draft', { publishedAt: null, tags: ['Secret'] }),
    ],
    projects: [item('brand', { route: '/work/brand', tags: ['Design'] })],
  });

  it('writes a tag index and a page per tag for a collection with a listing, leaving draft-only tags out', () => {
    const result = publishSite(tagged());
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path).filter((path) => path.includes('tags'))).toEqual([
      'blog/tags/index.html',
      'blog/tags/rust/index.html',
      'blog/tags/web-dev/index.html',
    ]);
    expect(result.pages.filter((page) => page.kind === 'tag' || page.kind === 'tag-index')).toEqual([
      { kind: 'tag-index', collection: 'posts', lastModified: '2024-05-01T10:00:00.000Z', route: '/blog/tags', path: 'blog/tags/index.html' },
      { kind: 'tag', collection: 'posts', tag: 'rust', lastModified: '2024-05-01T10:00:00.000Z', route: '/blog/tags/rust', path: 'blog/tags/rust/index.html' },
      { kind: 'tag', collection: 'posts', tag: 'web-dev', lastModified: '2024-05-01T10:00:00.000Z', route: '/blog/tags/web-dev', path: 'blog/tags/web-dev/index.html' },
    ]);
  });

  it('renders the tag page with both posts, and links tags from posts under the base path', () => {
    const result = publishSite(tagged(), { basePath: '/site' });
    const rust = result.files.find((file) => file.path === 'blog/tags/rust/index.html')!.content;
    expect(rust).toContain('<title>Posts tagged “rust”</title>');
    expect(rust).toContain('href="/site/blog/second"');
    expect(rust).toContain('href="/site/blog/first"');
    const post = result.files.find((file) => file.path === 'blog/first/index.html')!.content;
    expect(post).toContain('<a class="pb-tag" href="/site/blog/tags/rust" rel="tag">Rust</a>');
  });

  it('adds tag pages to the sitemap', () => {
    const sitemap = publishSite(tagged(), { siteUrl: 'https://me.example' }).files.find((file) => file.path === 'sitemap.xml')!.content;
    expect(sitemap).toContain('<loc>https://me.example/blog/tags</loc>');
    expect(sitemap).toContain('<loc>https://me.example/blog/tags/web-dev</loc>');
    expect(sitemap).not.toContain('secret');
  });

  it('writes no tag pages when nothing published has tags', () => {
    const result = publishSite(blogDoc());
    expect(result.pages.some((page) => page.kind === 'tag-index')).toBe(false);
  });

  it('blames the tag page when it clashes with a post', () => {
    const doc = tagged();
    doc.content!.posts!.push(item('tags', { route: '/blog/tags' }));
    const result = publishSite(doc);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'duplicate-route', collection: 'posts' })]);
    expect(result.errors[0]?.message).toMatch(/^Post "tags" and the posts tag index both publish to blog\/tags\/index.html/);
  });

  it('does not repeat the error of a listing with an unusable route', () => {
    const doc = tagged();
    doc.content!.postsListing = { route: '/bad route', title: 'Blog' };
    expect(codes(publishSite(doc).errors)).toEqual(['invalid-route']);
  });
});

describe('publishSite: RSS feed', () => {
  const feedDoc = () => blogDoc({
    posts: [
      item('first', { publishedAt: '2024-01-01T00:00:00Z', excerpt: 'Fish & chips', tags: ['Food', 'food', 'Travel'] }),
      item('second', { title: 'Second <post>', coverImage: { url: 'https://img.test/cover.png', alt: '' } }),
      item('draft', { publishedAt: null }),
    ],
    postsListing: { route: '/blog', title: 'Blog', description: 'Notes' },
  });
  const feedOf = (result: ReturnType<typeof publishSite>) =>
    result.files.find((file) => file.path === 'feed.xml')?.content as string | undefined;

  it('lists published posts newest first with absolute links, dates, excerpts and tags', () => {
    const feed = feedOf(publishSite(feedDoc(), { siteUrl: 'https://me.example/site' }))!;
    expect(feed).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<rss version="2.0"/);
    expect(feed).toContain('<title>Blog</title>');
    expect(feed).toContain('<link>https://me.example/site/blog</link>');
    expect(feed).toContain('<description>Notes</description>');
    expect(feed).toContain('<atom:link href="https://me.example/site/feed.xml" rel="self" type="application/rss+xml"/>');
    expect(feed).toContain('<lastBuildDate>Wed, 01 May 2024 10:00:00 GMT</lastBuildDate>');
    expect(feed.indexOf('/blog/second')).toBeLessThan(feed.indexOf('/blog/first'));
    expect(feed).toContain('<title>Second &lt;post&gt;</title>');
    expect(feed).toContain('<guid isPermaLink="true">https://me.example/site/blog/first</guid>');
    expect(feed).toContain('<pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>');
    expect(feed).toContain('<description>Fish &amp; chips</description>');
    expect(feed).toContain('<category>Food</category>\n    <category>food</category>\n    <category>Travel</category>');
    expect(feed).not.toContain('draft');
  });

  it('gives a cover image an enclosure with its real size, or none when the size is not known', () => {
    // Nothing says how big https://img.test/cover.png is, and RSS needs the length in bytes.
    expect(feedOf(publishSite(feedDoc(), { siteUrl: 'https://me.example' }))).not.toContain('<enclosure');

    const doc = feedDoc();
    doc.assets = {
      'img-cover': {
        id: 'img-cover', type: 'image', url: 'https://img.test/cover.png', mimeType: 'image/png',
        variants: [
          { url: 'https://img.test/cover.webp', file: 'cover-640w.abcdef012345.webp', mimeType: 'image/webp', width: 640, height: 320, bytes: 900 },
          { url: 'https://img.test/cover.png', file: 'cover-640w.abcdef012345.png', mimeType: 'image/png', width: 640, height: 320, bytes: 12345 },
        ],
      },
    };
    const feed = feedOf(publishSite(doc, { siteUrl: 'https://me.example' }))!;
    expect(feed).toContain('<enclosure url="https://img.test/cover.png" length="12345" type="image/png"/>');
    expect(feed.match(/<enclosure/g)).toHaveLength(1);

    // A size that is missing, zero or not a whole number does not count.
    for (const bytes of [undefined, 0, -5, 1.5, Number.NaN]) {
      const variant = { ...doc.assets['img-cover']!.variants![1]!, bytes };
      if (bytes === undefined) delete variant.bytes;
      const sizeless = { ...doc, assets: { 'img-cover': { ...doc.assets['img-cover']!, variants: [variant] } } };
      expect(feedOf(publishSite(sizeless, { siteUrl: 'https://me.example' }))).not.toContain('<enclosure');
    }
  });

  it('is linked from the head of every page', () => {
    const result = publishSite(feedDoc(), { siteUrl: 'https://me.example' });
    const link = '<link rel="alternate" type="application/rss+xml" title="Blog" href="https://me.example/feed.xml">';
    for (const path of ['index.html', 'about/index.html', 'blog/index.html', 'blog/first/index.html', 'work/brand/index.html']) {
      expect(result.files.find((file) => file.path === path)!.content).toContain(link);
    }
  });

  it('is not written without a site address or a posts listing', () => {
    const noSite = publishSite(feedDoc());
    expect(feedOf(noSite)).toBeUndefined();
    expect(noSite.files.find((file) => file.path === 'index.html')!.content).not.toContain('rss+xml');
    const doc = feedDoc();
    delete doc.content!.postsListing;
    expect(feedOf(publishSite(doc, { siteUrl: 'https://me.example' }))).toBeUndefined();
  });

  it('keeps only the newest 20 posts', () => {
    const posts = Array.from({ length: 25 }, (_, index) =>
      item(`p${String(index).padStart(2, '0')}`, { publishedAt: new Date(Date.UTC(2024, 0, index + 1)).toISOString() }));
    const feed = feedOf(publishSite(blogDoc({ posts }), { siteUrl: 'https://me.example' }))!;
    expect(feed.split('<item>').length - 1).toBe(20);
    expect(feed).toContain('/blog/p24');
    expect(feed).not.toContain('/blog/p04<');
  });

  it('strips characters XML cannot hold', () => {
    const feed = feedOf(publishSite(blogDoc({ posts: [item('ctl', { title: 'Bell\u0007 here' })] }), { siteUrl: 'https://me.example' }))!;
    expect(feed).toContain('<title>Bell here</title>');
  });
});
