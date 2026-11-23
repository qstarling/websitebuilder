import { describe, expect, it } from 'vitest';
import type { ContentItem } from '@portfolio-blog/schema-ts';
import {
  formatDate,
  publishedItems,
  renderContentItem,
  renderContentItemDocument,
  renderContentListing,
  renderContentListingDocument,
} from './index';
import { makeDoc } from './test/fixtures';

const post = (id: string, extra: Partial<ContentItem> = {}): ContentItem => ({
  id,
  route: `/blog/${id}`,
  title: `Post ${id}`,
  body: '',
  publishedAt: '2024-05-01T10:00:00Z',
  ...extra,
});

const blog = (posts: ContentItem[], listing = true) =>
  makeDoc([], {
    content: { posts, projects: [], ...(listing ? { postsListing: { route: '/blog', title: 'Writing', description: 'Notes & essays' } } : {}) },
  });

describe('publishedItems', () => {
  it('leaves drafts out and puts the newest first, then by title', () => {
    const doc = blog([
      post('old', { publishedAt: '2023-01-01T00:00:00Z' }),
      post('draft', { publishedAt: null }),
      post('b', { title: 'B', publishedAt: '2024-06-01T00:00:00Z' }),
      post('a', { title: 'A', publishedAt: '2024-06-01T00:00:00Z' }),
      post('nodate', { publishedAt: undefined }),
    ]);
    expect(publishedItems(doc, 'posts').map((item) => item.id)).toEqual(['a', 'b', 'old']);
  });

  it('copes with a document without content', () => {
    expect(publishedItems(makeDoc(), 'projects')).toEqual([]);
  });
});

describe('formatDate', () => {
  it('formats the UTC date the same everywhere', () => {
    expect(formatDate('2024-05-01T23:30:00-02:00')).toBe('2 May 2024');
    expect(formatDate('nope')).toBeNull();
  });
});

describe('renderContentItem', () => {
  it('renders the title, date, tags, cover and body, with a link back to the listing', () => {
    const doc = blog([post('hello', {
      title: 'Hello <world>',
      tags: ['news', 'a&b'],
      coverImage: { url: 'https://img.test/c.png', alt: 'Cover' },
      body: 'Read [more](/about).',
    })]);
    const { html, css, warnings } = renderContentItem(doc, 'posts', 'hello', { basePath: '/site' });
    expect(warnings).toEqual([]);
    expect(html).toContain('data-content-id="hello"');
    expect(html).toContain('<a href="/site/blog">← Writing</a>');
    expect(html).toContain('<h1>Hello &lt;world&gt;</h1>');
    expect(html).toContain('<time datetime="2024-05-01T10:00:00.000Z">1 May 2024</time>');
    expect(html).toContain('<span class="pb-tag">a&amp;b</span>');
    expect(html).toContain('<img class="pb-cover" src="https://img.test/c.png" alt="Cover"');
    expect(html).toContain('<p>Read <a href="/site/about">more</a>.</p>');
    expect(css).toContain('--color-primary');
    expect(css).toContain(':where(:root) .pb-content');
  });

  it('marks drafts, and leaves out the back link when there is no listing', () => {
    const { html } = renderContentItem(blog([post('d', { publishedAt: null })], false), 'posts', 'd');
    expect(html).toContain('<span class="pb-draft">Draft</span>');
    expect(html).not.toContain('pb-back');
  });

  it('drops a cover image that is not an absolute http(s) URL and reports it', () => {
    const doc = blog([post('x', { coverImage: { url: 'javascript:alert(1)', alt: '' } })]);
    const { html, warnings } = renderContentItem(doc, 'posts', 'x');
    expect(html).not.toContain('javascript:');
    expect(warnings[0]?.code).toBe('invalid-url');
  });

  it('reports a missing item and renders nothing', () => {
    const result = renderContentItem(blog([]), 'posts', 'nope');
    expect(result.html).toBe('');
    expect(result.warnings[0]?.code).toBe('missing-page');
  });

  it('scopes its CSS to the root selector for previews', () => {
    const { css } = renderContentItem(blog([post('x')]), 'posts', 'x', { rootSelector: '.preview', responsive: 'container' });
    expect(css).toContain(':where(.preview) .pb-body');
    expect(css).toContain('container-type: inline-size');
  });

  it('builds a full document with the excerpt as its description', () => {
    const doc = blog([post('x', { title: 'T"itle', excerpt: 'Short "summary"' })]);
    const { html } = renderContentItemDocument(doc, 'posts', 'x', { lang: 'fr' });
    expect(html).toMatch(/^<!doctype html>\n<html lang="fr">/);
    expect(html).toContain('<title>T&quot;itle</title>');
    expect(html).toContain('<meta name="description" content="Short &quot;summary&quot;">');
  });
});

describe('renderContentListing', () => {
  it('lists published items newest first, linking to their normalised routes', () => {
    const doc = blog([
      post('old', { publishedAt: '2020-01-01T00:00:00Z', excerpt: 'Older' }),
      post('new', { route: '/blog//new/', publishedAt: '2024-01-01T00:00:00Z' }),
      post('draft', { publishedAt: null }),
    ]);
    const { html } = renderContentListing(doc, 'posts', { basePath: '/site' });
    expect(html).toContain('<h1>Writing</h1><p class="pb-intro">Notes &amp; essays</p>');
    expect(html.indexOf('data-content-id="new"')).toBeLessThan(html.indexOf('data-content-id="old"'));
    expect(html).toContain('<a href="/site/blog/new">Post new</a>');
    expect(html).toContain('<p class="pb-excerpt">Older</p>');
    expect(html).not.toContain('draft');
  });

  it('says when nothing is published yet', () => {
    expect(renderContentListing(blog([post('d', { publishedAt: null })]), 'posts').html).toContain('Nothing has been published here yet.');
  });

  it('renders nothing for a collection without a listing', () => {
    expect(renderContentListing(blog([post('a')], false), 'posts').html).toBe('');
    expect(renderContentListingDocument(blog([post('a')], false), 'posts').html).toBe('');
  });
});
