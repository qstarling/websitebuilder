import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileNameFor, isStatePath, kindOf, toNative, toPosix } from './layout.js';

const name = (route: string, taken: string[] = [], id = 'post-abc') => fileNameFor('posts', { id, route }, new Set(taken));

describe('fileNameFor', () => {
  it('names a file after the last segment of the route', () => {
    expect(name('/blog/Hello, Wörld!')).toBe('posts/hello-world.md');
    expect(name('/blog/2026/notes/')).toBe('posts/notes.md');
    expect(fileNameFor('projects', { id: 'p', route: '/work/chair' }, new Set())).toBe('projects/chair.md');
  });

  it('falls back to the id, then to "item", for a route with nothing usable', () => {
    expect(name('/')).toBe('posts/post-abc.md');
    expect(name('/blog/😀', [], '✓')).toBe('posts/item.md');
  });

  it('adds -2, -3... on a collision, comparing lowercased', () => {
    expect(name('/x/hello', ['posts/hello.md'])).toBe('posts/hello-2.md');
    expect(name('/x/hello', ['posts/hello.md', 'posts/hello-2.md'])).toBe('posts/hello-3.md');
    expect(name('/x/hello', ['projects/hello.md'])).toBe('posts/hello.md');
  });

  it('avoids Windows device names and stays within 63 characters', () => {
    expect(name('/blog/con')).toBe('posts/con-item.md');
    expect(name('/blog/LPT1')).toBe('posts/lpt1-item.md');
    const long = 'a'.repeat(58) + '-bcd';
    const first = `posts/${'a'.repeat(58)}-b.md`;
    expect(name(`/x/${long}`)).toBe(first);
    const taken = [first];
    for (let n = 2; n <= 100; n += 1) taken.push(name(`/x/${long}`, taken));
    expect(taken.at(-1)).toBe(`posts/${'a'.repeat(58)}-100.md`);
    expect(taken.every((file) => /^posts\/[a-z0-9-]{1,63}\.md$/.test(file))).toBe(true);
  });
});

describe('state paths', () => {
  it('accepts only what the CLI writes', () => {
    for (const ok of ['posts/a.md', 'projects/a-b-1.md', 'posts/a.remote.md']) expect(isStatePath(ok)).toBe(true);
    for (const bad of ['../x.md', '/etc/passwd', 'posts/../x.md', 'posts\\x.md', 'C:/x.md', 'posts/A.md', 'posts/a.txt', 'pages/a.md',
      'posts/a/b.md', `posts/${'a'.repeat(64)}.md`, 'posts/.md', 7, null]) {
      expect(isStatePath(bad)).toBe(false);
    }
  });

  it('names the collection of a path', () => {
    expect([kindOf('posts/a.md'), kindOf('projects/a.md'), kindOf('postsx/a.md')]).toEqual(['posts', 'projects', undefined]);
  });

  it('converts between POSIX and native paths, Windows too', () => {
    expect(toNative('C:\\site', 'posts/a.md', path.win32)).toBe('C:\\site\\posts\\a.md');
    expect(toPosix('posts\\a.md', path.win32)).toBe('posts/a.md');
    expect(toNative('/site', 'posts/a.md', path.posix)).toBe('/site/posts/a.md');
    expect(toPosix(path.join('posts', 'a.md'))).toBe('posts/a.md');
  });
});
