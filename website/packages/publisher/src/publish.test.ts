import { describe, expect, it } from 'vitest';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { publishSite } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);
const pathsOf = (doc: SiteDocument, options = {}) => publishSite(doc, options).files.map((file) => file.path);
const fileOf = (doc: SiteDocument, path: string, options = {}) => publishSite(doc, options).files.find((file) => file.path === path);

describe('publishSite: files', () => {
  const doc = () => makeDoc({ home: '/', about: '/about', post: '/blog/hello', notFound: '/404' });

  it('writes one file per page, at the path its route maps to', () => {
    const result = publishSite(doc());
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual(['404.html', 'about/index.html', 'blog/hello/index.html', 'index.html']);
    expect(result.pages).toEqual([
      { kind: 'page', pageId: 'notFound', route: '/404', path: '404.html' },
      { kind: 'page', pageId: 'about', route: '/about', path: 'about/index.html' },
      { kind: 'page', pageId: 'post', route: '/blog/hello', path: 'blog/hello/index.html' },
      { kind: 'page', pageId: 'home', route: '/', path: 'index.html' },
    ].sort((a, b) => a.route.localeCompare(b.route, 'en')) as unknown[]);
    expect(result.files.every((file) => file.contentType === 'text/html; charset=utf-8')).toBe(true);
  });

  it('writes complete standalone documents with the page title', () => {
    const html = fileOf(doc(), 'about/index.html')?.content ?? '';
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>Title of about</title>');
    expect(html).toContain('<main data-page-id="about"');
  });

  it('publishes only that page in each file', () => {
    const withNodes = makeDoc({ home: '/', about: '/about' }, [
      node('h', 'text', 'home', { properties: { text: 'On home' } }),
      node('a', 'text', 'about', { properties: { text: 'On about' } }),
    ]);
    expect(fileOf(withNodes, 'index.html')?.content).toContain('On home');
    expect(fileOf(withNodes, 'index.html')?.content).not.toContain('On about');
    expect(fileOf(withNodes, 'about/index.html')?.content).toContain('On about');
  });

  it('uses real media queries, not container queries, and ships no JavaScript', () => {
    const responsive = makeDoc({ home: '/' }, [
      node('box', 'container', 'home', {
        layout: [{ breakpoint: 'base', x: 0, y: 0, width: 10, height: 10 }, { breakpoint: 'md', x: 5, y: 5, width: 20, height: 20 }],
      }),
    ]);
    const html = fileOf(responsive, 'index.html')?.content ?? '';
    expect(html).toContain('@media (min-width: 768px)');
    expect(html).not.toContain('@container');
    expect(html).not.toContain('container-type');
    expect(html).not.toContain('<script');
  });

  it('passes lang and breakpoints through', () => {
    const custom = makeDoc({ home: '/' }, [node('b', 'container', 'home', { layout: [{ breakpoint: 'tablet', x: 0, y: 0, width: 1, height: 1 }] })]);
    const html = fileOf(custom, 'index.html', { lang: 'fr', breakpoints: { tablet: 620 } })?.content ?? '';
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('@media (min-width: 620px)');
  });

  it('is deterministic: output does not depend on the order pages were added', () => {
    const forward = publishSite(makeDoc({ a: '/a', b: '/b', c: '/c', home: '/' }));
    const reversed = publishSite(makeDoc({ home: '/', c: '/c', b: '/b', a: '/a' }));
    expect(reversed).toEqual(forward);
  });

  it('escapes a hostile title', () => {
    const hostile = makeDoc({ home: '/' });
    hostile.pages.home = { id: 'home', route: '/', title: '</title><script>alert(1)</script>', description: '"><script>' };
    const html = fileOf(hostile, 'index.html')?.content ?? '';
    expect(html).not.toContain('<script');
    expect(html.split('</title>').length - 1).toBe(1);
  });

  it('handles page ids that are names on Object.prototype', () => {
    const odd = makeDoc({ home: '/' });
    Object.defineProperty(odd.pages, '__proto__', { value: { id: '__proto__', route: '/proto', title: 'P' }, enumerable: true });
    expect(pathsOf(odd)).toEqual(['index.html', 'proto/index.html']);
  });
});

describe('publishSite: sitemap and robots', () => {
  const doc = () => makeDoc({ home: '/', about: '/about', notFound: '/404' });

  it('adds neither without a siteUrl', () => {
    expect(pathsOf(doc())).toEqual(['404.html', 'about/index.html', 'index.html']);
  });

  it('lists every page except the 404 page', () => {
    const result = publishSite(doc(), { siteUrl: 'https://example.com' });
    const sitemap = result.files.find((file) => file.path === 'sitemap.xml');
    expect(sitemap?.contentType).toBe('application/xml; charset=utf-8');
    expect(sitemap?.content).toContain('<loc>https://example.com/about</loc>');
    expect(sitemap?.content).toContain('<loc>https://example.com/</loc>');
    expect(sitemap?.content).not.toContain('404');
    expect(result.files.find((file) => file.path === 'robots.txt')?.content).toBe(
      'User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\n',
    );
  });

  it('keeps a base path and drops trailing slashes', () => {
    const result = publishSite(doc(), { siteUrl: 'https://me.github.io/site///' });
    expect(result.files.find((file) => file.path === 'sitemap.xml')?.content).toContain('<loc>https://me.github.io/site/about</loc>');
  });

  it.each(['ftp://example.com', 'javascript:alert(1)', 'example.com', 'https://user:pw@example.com', 'https://example.com?x=1', 'https://example.com#x', 'https://', 'https://a b.com'])(
    'rejects the siteUrl %j',
    (siteUrl) => {
      const result = publishSite(doc(), { siteUrl });
      expect(result.ok).toBe(false);
      expect(codes(result.errors)).toEqual(['invalid-site-url']);
    },
  );

  it('treats an empty siteUrl as not set', () => {
    expect(publishSite(doc(), { siteUrl: '' }).ok).toBe(true);
  });
});

describe('publishSite: base path', () => {
  const linkDoc = () =>
    makeDoc({ home: '/', about: '/about', notFound: '/404' }, [
      node('to-about', 'button', 'home', { properties: { label: 'About', href: '/about' } }),
      node('to-home', 'button', 'notFound', { properties: { label: 'Home', href: '/' } }),
      node('photo', 'image', 'about', { properties: { src: '/img/me.jpg', alt: '' } }),
      node('out', 'button', 'about', { properties: { label: 'Out', href: 'https://example.org/' } }),
    ]);
  const content = (result: ReturnType<typeof publishSite>, path: string) =>
    result.files.find((file) => file.path === path)?.content ?? '';

  it('prefixes root-relative links and images on every page, 404 included', () => {
    const result = publishSite(linkDoc(), { basePath: '/blog' });
    expect(result.ok).toBe(true);
    expect(content(result, 'index.html')).toContain('href="/blog/about"');
    expect(content(result, '404.html')).toContain('href="/blog/"');
    expect(content(result, 'about/index.html')).toContain('src="/blog/img/me.jpg"');
    expect(content(result, 'about/index.html')).toContain('href="https://example.org/"');
  });

  it('still writes the files at the root of the output', () => {
    expect(pathsOf(linkDoc(), { basePath: '/blog' })).toEqual(['404.html', 'about/index.html', 'index.html']);
  });

  it('keeps routes as written in the page list', () => {
    expect(publishSite(linkDoc(), { basePath: '/blog' }).pages.map((page) => page.route)).toEqual(['/', '/404', '/about']);
  });

  it('leaves links alone without a base path', () => {
    expect(content(publishSite(linkDoc()), 'index.html')).toContain('href="/about"');
    expect(content(publishSite(linkDoc(), { basePath: '/' }), 'index.html')).toContain('href="/about"');
  });

  it('takes the base path from the path of siteUrl', () => {
    const result = publishSite(linkDoc(), { siteUrl: 'https://me.github.io/site/' });
    expect(result.ok).toBe(true);
    expect(content(result, 'index.html')).toContain('href="/site/about"');
    expect(content(result, 'sitemap.xml')).toContain('<loc>https://me.github.io/site/about</loc>');
  });

  it('adds an explicit base path to a siteUrl without one', () => {
    const result = publishSite(linkDoc(), { siteUrl: 'https://me.github.io', basePath: 'site' });
    expect(content(result, 'index.html')).toContain('href="/site/about"');
    expect(content(result, 'sitemap.xml')).toContain('<loc>https://me.github.io/site/</loc>');
    expect(content(result, 'sitemap.xml')).toContain('<loc>https://me.github.io/site/about</loc>');
  });

  it('accepts a base path that matches the siteUrl path', () => {
    expect(publishSite(linkDoc(), { siteUrl: 'https://me.github.io/site', basePath: '/site/' }).ok).toBe(true);
  });

  it.each([
    ['/other', 'https://me.github.io/site'],
    ['/', 'https://me.github.io/site'],
  ])('fails when the base path %j does not match the siteUrl %j', (basePath, siteUrl) => {
    const result = publishSite(linkDoc(), { siteUrl, basePath });
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(codes(result.errors)).toEqual(['base-path-mismatch']);
  });

  it.each(['/a/../b', '/a b', 'https://example.com/blog', '/blog?x=1', '/"><script>'])('fails for the base path %j', (basePath) => {
    const result = publishSite(linkDoc(), { basePath });
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(codes(result.errors)).toEqual(['invalid-base-path']);
  });

  it('fails when the siteUrl path cannot be a base path', () => {
    const result = publishSite(linkDoc(), { siteUrl: 'https://example.com/a/../b' });
    expect(result.ok).toBe(false);
    expect(codes(result.errors)).toEqual(['invalid-site-url']);
  });

  it('skips robots.txt under a base path, with a warning, but keeps the sitemap', () => {
    const result = publishSite(linkDoc(), { siteUrl: 'https://me.github.io/site' });
    expect(pathsOf(linkDoc(), { siteUrl: 'https://me.github.io/site' })).toEqual(['404.html', 'about/index.html', 'index.html', 'sitemap.xml']);
    expect(codes(result.warnings)).toEqual(['no-robots-txt']);
    expect(result.warnings[0]?.message).toContain('https://me.github.io/site/sitemap.xml');
  });
});

describe('publishSite: errors stop the whole site', () => {
  it('fails when the document has no pages, without throwing', () => {
    for (const bad of [makeDoc({}), {} as SiteDocument, { pages: null } as unknown as SiteDocument, null as unknown as SiteDocument]) {
      const result = publishSite(bad);
      expect(result.ok).toBe(false);
      expect(codes(result.errors)).toEqual(['no-pages']);
      expect(result.files).toEqual([]);
    }
  });

  it('publishes nothing if one page has an unpublishable route', () => {
    const result = publishSite(makeDoc({ home: '/', evil: '/../../etc', fine: '/fine' }));
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(codes(result.errors)).toEqual(['invalid-route']);
    expect(result.errors[0]?.pageId).toBe('evil');
    expect(result.errors[0]?.message).toContain('Page "evil"');
    expect(result.pages.map((page) => page.pageId).sort()).toEqual(['fine', 'home']);
  });

  it.each([undefined, null, 5, 'about'])('rejects a page whose route is %j', (route) => {
    expect(codes(publishSite(makeDoc({ home: '/', other: route })).errors)).toEqual(['invalid-route']);
  });

  it('rejects a page object with no route at all', () => {
    const doc = makeDoc({ home: '/' });
    doc.pages.broken = { id: 'broken' } as never;
    expect(codes(publishSite(doc).errors)).toEqual(['invalid-route']);
  });

  it('rejects two pages that publish to the same file, blaming the later one consistently', () => {
    for (const routes of [{ a: '/about', b: '/about/' }, { b: '/about/', a: '/about' }]) {
      const result = publishSite(makeDoc({ home: '/', ...routes }));
      expect(codes(result.errors)).toEqual(['duplicate-route']);
      expect(result.errors[0]?.message).toMatch(/Pages "a" and "b"/);
    }
  });

  it('treats routes that differ only by case as the same file', () => {
    expect(codes(publishSite(makeDoc({ home: '/', a: '/About', b: '/about' })).errors)).toEqual(['duplicate-route']);
  });

  it('rejects a route that would need a file and a folder with the same name', () => {
    const result = publishSite(makeDoc({ home: '/', a: '/404', b: '/404.html' }));
    expect(result.ok).toBe(false);
    expect(codes(result.errors)).toEqual(['path-conflict']);
  });

  it('names the file that would also have to be a folder, and both pages', () => {
    const result = publishSite(makeDoc({ home: '/', a: '/404', b: '/404.html' }));
    expect(result.errors).toEqual([
      {
        code: 'path-conflict',
        message: '404.html would be both the file for page "/404" and the folder for page "/404.html" (404.html/index.html).',
        pageId: 'b',
      },
    ]);
  });

  it('reports every problem at once, not just the first', () => {
    const result = publishSite(makeDoc({ a: '/..', b: 'x', c: '/ok', d: '/ok/' }), { siteUrl: 'nope' });
    expect(codes(result.errors).sort()).toEqual(['duplicate-route', 'invalid-route', 'invalid-route', 'invalid-site-url']);
  });
});

describe('publishSite: warnings do not stop publishing', () => {
  it('warns when there is no home page', () => {
    const result = publishSite(makeDoc({ about: '/about' }));
    expect(result.ok).toBe(true);
    expect(codes(result.warnings)).toEqual(['no-home-page']);
  });

  it('carries renderer warnings, tagged with the page they came from', () => {
    const result = publishSite(makeDoc({ home: '/', about: '/about' }, [
      node('x', 'text', 'about', { style: { color: 'red; } body { display: none' } }),
    ]));
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'invalid-style', pageId: 'about', nodeId: 'x' })]);
    expect(result.files.find((file) => file.path === 'about/index.html')?.content).not.toContain('display: none');
  });

  it('says which node types need a runtime that static publishing does not include', () => {
    const result = publishSite(makeDoc({ home: '/' }, [
      node('m1', 'model3d', 'home'),
      node('m2', 'model3d', 'home'),
      node('i', 'interactive', 'home', { properties: { kind: 'link', href: '/' } }),
      node('c', 'component', 'home', { properties: { component: 'card' } }),
      node('card', 'container', null),
    ]));
    expect(result.ok).toBe(true);
    const messages = result.warnings.filter((warning) => warning.code === 'needs-runtime').map((warning) => warning.message);
    // Interactive nodes (links, disclosures) and components are plain HTML, so only 3D needs a runtime.
    expect(messages).toEqual([expect.stringContaining('model3d nodes (2) render as empty placeholders')]);
  });

  it('does not warn about nodes that are not on any page', () => {
    const result = publishSite(makeDoc({ home: '/' }, [node('loose', 'model3d', null)]));
    expect(codes(result.warnings)).toEqual([]);
  });
});
