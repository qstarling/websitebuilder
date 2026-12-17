import { describe, expect, it } from 'vitest';
import { createEmptyDocument, type ContentItem, type SiteDocument } from '@portfolio-blog/document';
import { checkContent, type Located } from './check.js';

const post = (id: string, fields: Partial<ContentItem> = {}): ContentItem => ({
  id, route: `/blog/${id}`, title: id, excerpt: null, tags: [], publishedAt: '2026-01-01T00:00:00Z', body: 'Text.', ...fields,
});

/** A document with an about page, a blog listing, `posts` and one project. */
function site(posts: ContentItem[], extra: Partial<SiteDocument> = {}): SiteDocument {
  const doc = createEmptyDocument();
  return {
    ...doc,
    pages: { home: { id: 'home', route: '/', title: 'Home' }, about: { id: 'about', route: '/about', title: 'About' } } as SiteDocument['pages'],
    content: { posts, projects: [post('chair', { route: '/work/chair' })], postsListing: { route: '/blog', title: 'Blog' } },
    assets: {
      fern: { id: 'fern', type: 'image', url: 'https://assets.example.com/fern.jpg' },
      chair: { id: 'chair', type: 'model', url: 'https://assets.example.com/chair.glb' },
    },
    ...extra,
  };
}

/** Every listed post came from a file `posts/<id>.md`, its route on line 4 and its tags on line 7. */
const files = (...ids: string[]): Located[] => ids.map((id) => ({ kind: 'posts', id, path: `posts/${id}.md`, lines: { route: 4, tags: 7, coverImage: 8 } }));

const codes = (doc: SiteDocument, ...ids: string[]) => {
  const { errors, warnings } = checkContent(doc, files(...ids));
  return { errors: errors.map((issue) => `${issue.path}:${issue.line ?? ''} ${issue.code}`), warnings: warnings.map((issue) => `${issue.path} ${issue.code}`) };
};

describe('checkContent', () => {
  it('passes a valid import', () => {
    expect(codes(site([post('a', { tags: ['news'] })]), 'a')).toEqual({ errors: [], warnings: [] });
  });

  it('checks a changed item against the schema, at the key', () => {
    const doc = site([post('a', { title: 3 as unknown as string, coverImage: { alt: 'x' } as ContentItem['coverImage'] })]);
    const { errors } = checkContent(doc, files('a'));
    expect(errors.map((issue) => [issue.line, issue.code, issue.message])).toEqual(expect.arrayContaining([
      [undefined, 'invalid-item', 'title: must be string'],
      [8, 'invalid-item', "coverImage: must have required property 'url'"],
    ]));
  });

  it('refuses a route another page, listing, item or draft has, or one the publisher cannot write', () => {
    const doc = site([
      post('a', { route: '/About/' }),
      post('b', { route: '/blog' }),
      post('c', { route: '/work/chair' }),
      post('d', { route: '/blog/d', publishedAt: null }),
      post('e', { route: '/blog/D', publishedAt: null }),
      post('f', { route: '/blog/con' }),
      post('a', { route: '/blog/dupe' }),
    ]);
    const { errors } = checkContent(doc, files('a', 'c', 'e'));
    expect(errors.map((issue) => `${issue.path}:${issue.line ?? ''} ${issue.code} ${issue.message}`)).toEqual([
      'posts/a.md: duplicate-id two posts have the id "a"',
      'posts/b: duplicate-route "/blog" is also the post listing',
      'posts/f: invalid-route "/blog/con": "con" is a reserved file name on Windows',
      'posts/a.md:4 duplicate-route "/About/" is also page "about"',
      'posts/c.md:4 duplicate-route "/work/chair" is also project "chair"',
      'posts/e.md:4 duplicate-route "/blog/D" is also post "d"',
    ]);
  });

  it('refuses a route, a draft’s too, that a published item’s tag page or the tag index has', () => {
    const doc = site([post('a', { tags: ['News'] }), post('b', { route: '/blog/tags/news', publishedAt: null }), post('c', { route: '/blog/tags', publishedAt: null, tags: ['x'] })]);
    expect(checkContent(doc, files('b', 'c')).errors.map((issue) => `${issue.path}:${issue.line} ${issue.message}`)).toEqual([
      'posts/b.md:4 "/blog/tags/news" is also the page of the post tag "news"',
      'posts/c.md:4 "/blog/tags" is also the post tag index',
    ]);
    // A draft's tags get no page until it is published.
    expect(codes(site([post('a', { tags: ['news'], publishedAt: null }), post('b', { route: '/blog/tags/news' })]), 'b').errors).toEqual([]);
  });

  it('refuses empty and repeated tags, and warns about tags that get no page or share one', () => {
    const doc = site([post('a', { tags: ['', 'x', 'x', '😀', 'Type Script', 'type-script'] }), post('b', { tags: ['TYPE script'] })]);
    expect(codes(doc, 'a')).toEqual({
      errors: ['posts/a.md:7 empty-tag', 'posts/a.md:7 duplicate-tag'],
      warnings: ['posts/a.md tag-without-page', 'posts/a.md tag-variants', 'posts/a.md tag-shares-page'],
    });
  });

  it('refuses an image that is missing, not an image, or not online, and warns about http and local ones', () => {
    const body = [
      '![a](asset:fern) ![b](asset\\:gone) ![c](<asset:chair>) [a link](asset:link-only)',
      '![d](images/d.png) ![e](file:///e.png) ![f](http://e.com/f.png) ![g](http://localhost:5173/g.png) ![h](https://e.com/h.png)',
    ].join('\n');
    const doc = site([post('a', { body, coverImage: { assetId: 'nope', alt: '' } }), post('b', { coverImage: { url: 'http://127.0.0.1/c.jpg', alt: '' } })]);
    expect(codes(doc, 'a', 'b')).toEqual({
      errors: ['posts/a.md:8 missing-asset', 'posts/a.md: missing-asset', 'posts/a.md: not-image', 'posts/a.md: missing-asset',
        'posts/a.md: local-image', 'posts/a.md: local-image'],
      warnings: ['posts/a.md insecure-image', 'posts/a.md local-url', 'posts/b.md local-url'],
    });
  });

  it('reads images as the renderer does: none in code', () => {
    const body = '`![a](images/a.png)`\n\n```\n![b](images/b.png)\n```\n\n~~~md\n![c](c.png)\n~~~\n\n![d](images/d.png)';
    expect(codes(site([post('a', { body })]), 'a').errors).toEqual(['posts/a.md: local-image']);
  });

  it('leaves items no file changed alone, but for routes and ids', () => {
    expect(codes(site([post('a', { tags: ['', ''] })]))).toEqual({ errors: [], warnings: [] });
  });

  it('checks the whole document, then a dry publish, whose route errors include generated pages', () => {
    const invalid = site([post('a')], { tokens: undefined as unknown as SiteDocument['tokens'] });
    expect(codes(invalid, 'a').errors).toEqual(['document: invalid-document']);
    const tagClash = site([post('a', { tags: ['news'] })], {
      pages: { home: { id: 'home', route: '/', title: 'Home' }, tags: { id: 'tags', route: '/blog/tags/news', title: 'News' } } as SiteDocument['pages'],
    });
    expect(codes(tagClash, 'a').errors).toEqual(['document: duplicate-route']);
  });

  it('passes the publisher’s warnings about changed items through', () => {
    const doc = site([post('a', { coverImage: { url: 'https://e.com/a.jpg', alt: '' } }), post('b', { coverImage: { url: 'https://e.com/b.jpg', alt: '' } })]);
    expect(codes(doc, 'a').warnings).toEqual(['posts/a.md missing-alt']);
  });
});
