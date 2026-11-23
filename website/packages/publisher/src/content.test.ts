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
    const post = result.files.find((file) => file.path === 'blog/second/index.html')!.content;
    expect(post).toContain('<title>Title second</title>');
    expect(post).toContain('<strong>second</strong>');
    expect(post).toContain('<a href="/site/blog">← Blog</a>');
    const listing = result.files.find((file) => file.path === 'blog/index.html')!.content;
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
    expect(result.files.map((file) => file.path)).toEqual(['blog/only/index.html', 'index.html']);
    expect(codes(result.warnings)).toEqual([]);
  });
});
