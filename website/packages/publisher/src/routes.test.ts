import { describe, expect, it } from 'vitest';
import { findPathConflicts, routeToPath } from './routes.js';

const path = (route: unknown) => {
  const result = routeToPath(route);
  return result.ok ? result.path : `ERROR: ${result.reason}`;
};

describe('routeToPath', () => {
  it.each([
    ['/', 'index.html'],
    ['/about', 'about/index.html'],
    ['/about/', 'about/index.html'],
    ['//about', 'about/index.html'],
    ['/blog/hello-world', 'blog/hello-world/index.html'],
    ['/Blog/Hello_World~1', 'Blog/Hello_World~1/index.html'],
    ['/v1.2/notes', 'v1.2/notes/index.html'],
    ['/404', '404.html'],
    ['/404/', '404.html'],
    ['/blog/404', 'blog/404/index.html'],
  ])('maps %s to %s', (route, expected) => {
    expect(path(route)).toBe(expected);
  });

  it('reports the normalised route', () => {
    expect(routeToPath('//blog///post/')).toEqual({ ok: true, route: '/blog/post', path: 'blog/post/index.html' });
    expect(routeToPath('/')).toEqual({ ok: true, route: '/', path: 'index.html' });
  });

  it.each([
    ['not a string', undefined],
    ['not a string', 42],
    ['not a string', null],
    ['no leading slash', 'about'],
    ['empty', ''],
    ['parent traversal', '/../etc/passwd'],
    ['parent traversal mid-route', '/a/../b'],
    ['parent segment', '/..'],
    ['current segment', '/.'],
    ['hidden file', '/.git'],
    ['hidden folder', '/.well-known/x'],
    ['backslash', '/a\\b'],
    ['backslash traversal', '/..\\..\\x'],
    ['drive letter', '/C:/x'],
    ['colon', '/a:b'],
    ['space', '/a b'],
    ['percent encoding', '/%2e%2e/x'],
    ['non-ASCII', '/café'],
    ['query string', '/a?b=1'],
    ['fragment', '/a#b'],
    ['null byte', '/a\u0000b'],
    ['newline', '/a\nb'],
    ['trailing dot (Windows drops it)', '/about.'],
    ['Windows reserved name', '/con'],
    ['Windows reserved name with extension', '/nul.txt'],
    ['Windows reserved name, mixed case', '/Com1/x'],
    ['generated file', '/sitemap.xml'],
    ['generated file, mixed case', '/Robots.txt/anything'],
    ['generated feed', '/feed.xml'],
    ['generated headers', '/_headers'],
    ['generated headers, mixed case, as a folder', '/_Headers/x'],
  ])('rejects %s: %j', (_label, route) => {
    expect(routeToPath(route).ok).toBe(false);
  });

  it('rejects routes that are too deep or have a very long segment', () => {
    expect(routeToPath(`/${Array(10).fill('a').join('/')}`).ok).toBe(true);
    expect(routeToPath(`/${Array(11).fill('a').join('/')}`).ok).toBe(false);
    expect(routeToPath(`/${'a'.repeat(100)}`).ok).toBe(true);
    expect(routeToPath(`/${'a'.repeat(101)}`).ok).toBe(false);
  });

  it('never yields a path that could leave the output folder', () => {
    for (const route of ['/a', '/a/b', '/', '/404', '/x.y/z']) {
      const result = routeToPath(route);
      expect(result.ok && !result.path.startsWith('/') && !result.path.includes('..') && !result.path.includes('\\')).toBe(true);
    }
  });
});

describe('findPathConflicts', () => {
  it('finds a file that is also a folder', () => {
    expect(findPathConflicts(['404.html', '404.html/index.html'])).toEqual([{ file: '404.html', nested: '404.html/index.html' }]);
  });

  it('ignores case, as macOS and Windows do', () => {
    expect(findPathConflicts(['X.html', 'x.html/index.html'])).toEqual([{ file: 'X.html', nested: 'x.html/index.html' }]);
  });

  it('allows ordinary nesting', () => {
    expect(findPathConflicts(['index.html', 'a/index.html', 'a/b/index.html', '404.html'])).toEqual([]);
  });
});
