import { describe, expect, it } from 'vitest';
import {
  addContentItem,
  createEmptyDocument,
  getContentItem,
  getContentItemErrors,
  getContentListingErrors,
  getDocumentErrors,
  isPublished,
  publishedTime,
  removeContentItem,
  setContentListing,
  slugify,
  trimTrailingSlashes,
  uniqueRoute,
  updateContentItem,
  validateDocument,
  type SiteDocument,
} from '../index';

const withHome = (): SiteDocument => ({
  ...createEmptyDocument(),
  pages: { home: { id: 'home', route: '/', title: 'Home' } },
});

describe('slugify', () => {
  it.each([
    ['Hello, World!', 'hello-world'],
    ['  Café crème  ', 'cafe-creme'],
    ['---', 'untitled'],
    ['日本語', 'untitled'],
    ['Version 2.0 release', 'version-2-0-release'],
  ])('%s -> %s', (input, slug) => {
    expect(slugify(input)).toBe(slug);
  });

  it('gives the fallback for text with nothing usable', () => {
    expect(slugify('***', 'project')).toBe('project');
    expect(slugify('My Site!', 'project')).toBe('my-site');
  });

  it('keeps slugs to 60 characters without a trailing dash', () => {
    const slug = slugify('word '.repeat(40));
    expect(slug.length).toBeLessThanOrEqual(60);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('trimTrailingSlashes', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['///', ''],
    ['/blog', '/blog'],
    ['/blog///', '/blog'],
    ['/a//b/', '/a//b'],
    ['https://host.test/', 'https://host.test'],
  ])('trims %j to %j', (raw, expected) => {
    expect(trimTrailingSlashes(raw)).toBe(expected);
  });

  it('trims 100,000 characters of slashes that do not reach the end quickly', () => {
    const raw = `a${'/'.repeat(100_000)}a/`;
    const before = process.cpuUsage();
    expect(trimTrailingSlashes(raw)).toBe(raw.slice(0, -1));
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(500);
  });
});

describe('isPublished', () => {
  const NOW = Date.parse('2024-06-01T00:00:00Z');

  it.each([
    [null, undefined, false],
    ['', undefined, false],
    ['not a date', undefined, false],
    ['2024-06-02T00:00:00Z', undefined, true],
    ['2024-06-02T00:00:00Z', NOW, false],
    ['2024-06-01T00:00:00Z', NOW, true],
    ['2024-06-01T02:00:00+02:00', NOW, true],
  ])('%j as of %j is %j', (publishedAt, now, published) => {
    expect(isPublished({ publishedAt }, now)).toBe(published);
  });

  it('reads the publication time, or null for a draft', () => {
    expect(publishedTime({ publishedAt: '2024-06-01T00:00:00Z' })).toBe(NOW);
    expect(publishedTime({ publishedAt: 'nope' })).toBeNull();
  });

  it('reads a leap second as the second after :59', () => {
    const next = Date.parse('1991-01-01T00:00:00Z');
    expect(publishedTime({ publishedAt: '1990-12-31T23:59:60Z' })).toBe(next);
    expect(publishedTime({ publishedAt: '1990-12-31T15:59:60-08:00' })).toBe(next);
    expect(publishedTime({ publishedAt: '1990-12-31T23:59:60.5Z' })).toBe(next + 500);
    expect(isPublished({ publishedAt: '1990-12-31T23:59:60Z' })).toBe(true);
  });
});

describe('addContentItem', () => {
  it('adds a valid draft and creates the listing page the first time', () => {
    const { document, item } = addContentItem(withHome(), 'posts', { title: 'First post' });
    expect(item).toMatchObject({ title: 'First post', route: '/blog/first-post', publishedAt: null, body: '' });
    expect(item.id).toMatch(/^post-/);
    expect(document.content?.postsListing).toEqual({ route: '/blog', title: 'Blog' });
    expect(document.content?.projects).toEqual([]);
    expect(validateDocument(document)).toBe(true);
    expect(isPublished(item)).toBe(false);
  });

  it('never reuses a route, including a page route or the listing route', () => {
    let doc = withHome();
    doc.pages.taken = { id: 'taken', route: '/blog/same', title: 'Taken' };
    doc = addContentItem(doc, 'posts', { title: 'Same' }).document;
    const second = addContentItem(doc, 'posts', { title: 'Same' });
    expect(getContentItem(doc, 'posts', doc.content!.posts[0]!.id)?.route).toBe('/blog/same-2');
    expect(second.item.route).toBe('/blog/same-3');
    expect(uniqueRoute(doc, '/', 'blog')).toBe('/blog-2');
  });

  it('trims a listing route\'s trailing slashes in linear time, however many slashes a document holds', () => {
    expect(trimTrailingSlashes('/blog///')).toBe('/blog');
    expect(trimTrailingSlashes('///')).toBe('');
    expect(trimTrailingSlashes('/a//b')).toBe('/a//b');
    // A run of slashes that does not reach the end took /\/+$/ seconds; CPU time, so a busy machine does not fail it.
    const prefix = `/a${'/'.repeat(100_000)}b`;
    const before = process.cpuUsage();
    expect(uniqueRoute(withHome(), prefix, 'post')).toBe(`${prefix}/post`);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(500);
  });

  it('keeps an existing listing route', () => {
    const doc = setContentListing(withHome(), 'projects', { route: '/work', title: 'Work' });
    const { item, document } = addContentItem(doc, 'projects', { title: 'Brand system' });
    expect(item.route).toBe('/work/brand-system');
    expect(document.content?.projectsListing?.route).toBe('/work');
  });
});

describe('updateContentItem and removeContentItem', () => {
  it('patches one item, removes fields set to undefined, and leaves others alone', () => {
    const first = addContentItem(withHome(), 'posts', { title: 'A', coverImage: { url: 'https://x.test/a.png', alt: '' } });
    const second = addContentItem(first.document, 'posts', { title: 'B' });
    const updated = updateContentItem(second.document, 'posts', first.item.id, { title: 'A2', coverImage: undefined });
    expect(getContentItem(updated, 'posts', first.item.id)).not.toHaveProperty('coverImage');
    expect(getContentItem(updated, 'posts', first.item.id)?.title).toBe('A2');
    expect(getContentItem(updated, 'posts', second.item.id)).toEqual(second.item);
    expect(updateContentItem(updated, 'posts', 'missing', { title: 'x' })).toBe(updated);

    const removed = removeContentItem(updated, 'posts', first.item.id);
    expect(removed.content?.posts.map((item) => item.id)).toEqual([second.item.id]);
  });
});

describe('content validation', () => {
  const item = { id: 'a', route: '/blog/a', title: 'A', body: '' };

  it('reports problems in one item relative to the item', () => {
    expect(getContentItemErrors(item)).toEqual([]);
    expect(getContentItemErrors({ ...item, publishedAt: 'yesterday' }).map((issue) => issue.path)).toEqual(['/publishedAt']);
    expect(getContentItemErrors({ ...item, coverImage: { url: '/local.png', alt: '' } }).map((issue) => issue.path)).toContain('/coverImage/url');
    expect(getContentItemErrors({ ...item, coverImage: { url: 'javascript:alert(1)//', alt: '' } })).not.toEqual([]);
    expect(getContentItemErrors({ id: 'a', route: '/a', title: 'A' })[0]?.message).toContain('body');
  });

  it('takes a cover from the assets or an address, exactly one, and a boolean decorative flag (v12)', () => {
    const paths = (coverImage: unknown) => getContentItemErrors({ ...item, coverImage }).map((issue) => issue.path);
    expect(paths({ assetId: 'img-0123456789abcdef', alt: 'A fern' })).toEqual([]);
    expect(paths({ assetId: 'a.b_c~d-e', alt: '', decorative: true })).toEqual([]);
    expect(paths({ url: 'https://x.test/a.png', alt: '', decorative: false })).toEqual([]);
    expect(paths({ url: 'https://x.test/a.png', assetId: 'img-1', alt: '' })).toContain('/coverImage');
    expect(paths({ alt: 'Nothing to show' })).toContain('/coverImage');
    for (const assetId of ['', 'img 1', 'img/1', 'img)1', 'x'.repeat(129)]) expect(paths({ assetId, alt: '' }), assetId).not.toEqual([]);
    expect(paths({ assetId: 'x'.repeat(128), alt: '' })).toEqual([]);
    expect(paths({ assetId: 'img-1', alt: '', decorative: 'yes' })).toContain('/coverImage/decorative');
    expect(paths({ assetId: 'img-1' })).not.toEqual([]);
  });

  it('limits a body to 200,000 characters, so the live preview stays fast (M3)', () => {
    expect(getContentItemErrors({ ...item, body: 'a'.repeat(200_000) })).toEqual([]);
    expect(getContentItemErrors({ ...item, body: 'a'.repeat(200_001) }).map((issue) => issue.path)).toEqual(['/body']);
  });

  it('checks listing settings', () => {
    expect(getContentListingErrors({ route: '/blog', title: 'Blog' })).toEqual([]);
    expect(getContentListingErrors({ route: 'blog', title: 'Blog' })).not.toEqual([]);
  });

  it('rejects two items with the same id in one collection, but not across collections', () => {
    const doc = { ...withHome(), content: { posts: [item, { ...item, route: '/blog/b' }], projects: [item] } };
    expect(getDocumentErrors(doc)).toEqual([{ path: '/content/posts/1/id', message: 'id "a" is used by another item' }]);
    expect(validateDocument({ ...doc, content: { posts: [item], projects: [item] } })).toBe(true);
  });
});
