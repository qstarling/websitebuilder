import { describe, expect, it } from 'vitest';
import { isPublished } from '@portfolio-blog/document/helpers';
import type { ContentItem } from '@portfolio-blog/schema-ts';
import {
  collectTags,
  formatDate,
  publishedItems,
  renderContentItem,
  renderContentItemDocument,
  renderContentListing,
  renderContentListingDocument,
  renderHtmlDocument,
  renderTagIndex,
  renderTagIndexDocument,
  renderTagPage,
  renderTagPageDocument,
  tagIndexRoute,
  tagRoute,
  tagSlug,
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

describe('scheduled items (L7)', () => {
  const doc = () => blog([
    post('now', { publishedAt: '2024-06-01T00:00:00Z', tags: ['Live'] }),
    post('later', { publishedAt: '2024-06-02T00:00:00Z', tags: ['Soon'] }),
  ]);
  const NOW = Date.parse('2024-06-01T00:00:00Z');

  it('counts every dated item as published unless a time is given', () => {
    expect(publishedItems(doc(), 'posts').map((item) => item.id)).toEqual(['later', 'now']);
    expect(publishedItems(doc(), 'posts', NOW).map((item) => item.id)).toEqual(['now']);
    expect(isPublished({ publishedAt: '2024-06-02T00:00:00Z' }, NOW)).toBe(false);
    expect(isPublished({ publishedAt: '2024-06-01T00:00:00Z' }, NOW)).toBe(true);
    expect(collectTags(doc(), 'posts', NOW).map((entry) => entry.slug)).toEqual(['live']);
  });

  it('publishes an item dated on a leap second', () => {
    const leap = blog([post('leap', { publishedAt: '1990-12-31T23:59:60Z' })]);
    expect(publishedItems(leap, 'posts').map((item) => item.id)).toEqual(['leap']);
    expect(publishedItems(leap, 'posts', Date.parse('1991-01-01T00:00:00Z')).map((item) => item.id)).toEqual(['leap']);
    expect(publishedItems(leap, 'posts', Date.parse('1990-12-31T23:59:59Z'))).toEqual([]);
  });

  it('leaves items dated after `now` out of listings, tag pages and the tag index', () => {
    for (const now of [NOW, '2024-06-01T00:00:00Z']) {
      expect(renderContentListing(doc(), 'posts', { now }).html).not.toContain('/blog/later');
      expect(renderTagIndex(doc(), 'posts', { now }).html).not.toContain('Soon');
      expect(renderTagPage(doc(), 'posts', 'soon', { now }).warnings.map((warning) => warning.code)).toEqual(['missing-page']);
    }
    expect(renderContentListing(doc(), 'posts').html).toContain('/blog/later');
  });

  it('throws for a time it cannot read', () => {
    expect(() => renderContentListing(doc(), 'posts', { now: 'tomorrow' })).toThrow(TypeError);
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
    expect(html).toContain('<a class="pb-tag" href="/site/blog/tags/news" rel="tag">news</a>');
    expect(html).toContain('<a class="pb-tag" href="/site/blog/tags/a-b" rel="tag">a&amp;b</a>');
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

describe('tagSlug', () => {
  it('lowercases, drops accents and joins words with "-"', () => {
    expect(tagSlug('TypeScript')).toBe('typescript');
    expect(tagSlug('  Café Racer  ')).toBe('cafe-racer');
    expect(tagSlug('C++ & Rust!')).toBe('c-rust');
    expect(tagSlug('3D')).toBe('3d');
  });

  it('is empty when nothing usable is left', () => {
    expect(tagSlug('🎉')).toBe('');
    expect(tagSlug('---')).toBe('');
  });

  it('keeps names Windows reserves from becoming folders', () => {
    expect(tagSlug('CON')).toBe('con-tag');
    expect(tagSlug('lpt1')).toBe('lpt1-tag');
  });

  it('caps the length without leaving a trailing "-"', () => {
    const slug = tagSlug(`${'a'.repeat(59)} b`);
    expect(slug).toBe('a'.repeat(59));
    expect(tagSlug('x'.repeat(200)).length).toBe(60);
  });
});

describe('tag routes', () => {
  it('sit under the listing route', () => {
    expect(tagIndexRoute('/blog/')).toBe('/blog/tags');
    expect(tagRoute('/blog', 'rust')).toBe('/blog/tags/rust');
    expect(tagIndexRoute('/')).toBe('/tags');
    expect(tagRoute('/', 'rust')).toBe('/tags/rust');
  });
});

describe('collectTags', () => {
  it('groups published items by slug, newest first, and sorts tags by name', () => {
    const doc = blog([
      post('old', { publishedAt: '2023-01-01T00:00:00Z', tags: ['rust', 'Web'] }),
      post('new', { publishedAt: '2024-01-01T00:00:00Z', tags: ['Rust', ' rust ', 'apps'] }),
      post('draft', { publishedAt: null, tags: ['secret'] }),
      post('emoji', { tags: ['🎉'] }),
    ]);
    const tags = collectTags(doc, 'posts');
    expect(tags.map((entry) => [entry.slug, entry.name, entry.items.map((item) => item.id)])).toEqual([
      ['apps', 'apps', ['new']],
      ['rust', 'Rust', ['new', 'old']],
      ['web', 'Web', ['old']],
    ]);
  });
});

describe('renderTagPage', () => {
  const doc = blog([
    post('one', { publishedAt: '2023-01-01T00:00:00Z', tags: ['Rust'], excerpt: 'First' }),
    post('two', { publishedAt: '2024-01-01T00:00:00Z', tags: ['rust', 'Wasm'] }),
    post('other', { tags: ['Go'] }),
  ]);

  it('lists the items with the tag, newest first, with links back', () => {
    const { html, warnings } = renderTagPage(doc, 'posts', 'rust', { basePath: '/site' });
    expect(warnings).toEqual([]);
    expect(html).toContain('<h1>Posts tagged “rust”</h1>');
    expect(html).toContain('<a href="/site/blog">← Writing</a> · <a href="/site/blog/tags">All tags</a>');
    expect(html.indexOf('data-content-id="two"')).toBeLessThan(html.indexOf('data-content-id="one"'));
    expect(html).not.toContain('data-content-id="other"');
    expect(html).toContain('<p class="pb-excerpt">First</p>');
  });

  it('warns and renders nothing for an unknown tag or a collection without a listing', () => {
    const unknown = renderTagPage(doc, 'posts', 'nope');
    expect(unknown.html).toBe('');
    expect(unknown.warnings.map((warning) => warning.code)).toEqual(['missing-page']);
    expect(renderTagPage(blog([post('a', { tags: ['x'] })], false), 'posts', 'x').html).toBe('');
  });

  it('wraps into a document titled after the tag', () => {
    const { html } = renderTagPageDocument(doc, 'posts', 'wasm');
    expect(html).toContain('<title>Posts tagged “Wasm”</title>');
  });
});

describe('renderTagIndex', () => {
  it('lists every tag with its count, linking to its page', () => {
    const doc = blog([post('a', { tags: ['Rust', 'Go'] }), post('b', { tags: ['rust'] })]);
    const { html } = renderTagIndex(doc, 'posts');
    expect(html).toContain('<h1>Tags</h1>');
    expect(html).toContain('<a class="pb-tag" href="/blog/tags/go" rel="tag">Go <span class="pb-count">1</span></a>');
    expect(html).toContain('<a class="pb-tag" href="/blog/tags/rust" rel="tag">Rust <span class="pb-count">2</span></a>');
    expect(html.indexOf('/tags/go')).toBeLessThan(html.indexOf('/tags/rust'));
    expect(renderTagIndexDocument(doc, 'posts').html).toContain('<title>Tags · Writing</title>');
  });

  it('says when nothing has tags', () => {
    expect(renderTagIndex(blog([post('a')]), 'posts').html).toContain('Nothing published here has tags yet.');
  });

  it('is linked from the listing only when some published item has tags', () => {
    expect(renderContentListing(blog([post('a', { tags: ['x'] })]), 'posts').html).toContain('<a href="/blog/tags">Browse by tag</a>');
    expect(renderContentListing(blog([post('a'), post('d', { publishedAt: null, tags: ['x'] })]), 'posts').html).not.toContain('Browse by tag');
  });

  it('shows tags as plain text when the collection has no listing', () => {
    const { html } = renderContentItem(blog([post('a', { tags: ['x'] })], false), 'posts', 'a');
    expect(html).toContain('<span class="pb-tag">x</span>');
    expect(html).not.toContain('/tags/');
  });
});

describe('feed links', () => {
  it('advertise an http(s) feed in the head and ignore anything else', () => {
    const doc = blog([post('a')]);
    const feed = { href: 'https://me.test/feed.xml', title: 'My "blog"' };
    const link = '<link rel="alternate" type="application/rss+xml" title="My &quot;blog&quot;" href="https://me.test/feed.xml">';
    expect(renderContentListingDocument(doc, 'posts', { feed }).html).toContain(link);
    expect(renderContentItemDocument(doc, 'posts', 'a', { feed }).html).toContain(link);
    expect(renderContentListingDocument(doc, 'posts', { feed: { href: 'javascript:alert(1)', title: 'x' } }).html).not.toContain('rss+xml');
    expect(renderContentListingDocument(doc, 'posts').html).not.toContain('rss+xml');
  });

  it('are added to ordinary pages too', () => {
    const doc = makeDoc();
    const pageId = Object.keys(doc.pages)[0]!;
    expect(renderHtmlDocument(doc, pageId, { feed: { href: 'https://me.test/feed.xml', title: 'Blog' } }).html).toContain('application/rss+xml');
  });
});
