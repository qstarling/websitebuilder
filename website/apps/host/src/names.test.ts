import { describe, expect, it } from 'vitest';
import { isDeployId, isSiteName, sitePathProblem } from './names.js';

describe('site names', () => {
  it.each(['a', 'blog', 'my-site', 'a1', '0', 'x'.repeat(49)])('accepts %s', (name) => expect(isSiteName(name)).toBe(true));
  it.each(['', '-a', 'a-', 'a--b', 'Blog', 'my_site', 'a.b', 'x'.repeat(50), '../x', 'a b'])('refuses %j', (name) => expect(isSiteName(name)).toBe(false));
  it('keeps a preview label within one DNS label', () => expect(`${'a'.repeat(12)}--${'x'.repeat(49)}`.length).toBeLessThanOrEqual(63));
});

describe('deploy ids', () => {
  it('are 12 base32 characters', () => {
    expect(isDeployId('abcdefgh2345')).toBe(true);
    expect(isDeployId('abcdefgh234')).toBe(false);
    expect(isDeployId('abcdefgh2341')).toBe(false);
    expect(isDeployId('../../etc/pa')).toBe(false);
  });
});

describe('site file paths', () => {
  it.each(['index.html', 'about/index.html', 'assets/hero-640w.0123456789ab.avif', 'feed.xml', '404.html', 'a/b/c/d.txt'])('accepts %s', (path) =>
    expect(sitePathProblem(path)).toBeNull());
  it.each([
    ['', 'empty'],
    ['/index.html', 'empty segment'],
    ['a//b', 'empty segment'],
    ['a/', 'empty segment'],
    ['../x', '".." segment'],
    ['a/./b', '"." segment'],
    ['a\\b', 'characters'],
    ['C:/x', 'characters'],
    ['a b', 'characters'],
    ['a%2e', 'characters'],
    ['a\u0000b', 'characters'],
    ['é.html', 'characters'],
  ])('refuses %j', (path, reason) => expect(sitePathProblem(path)).toContain(reason));
  it('refuses very long or deep paths', () => {
    expect(sitePathProblem('a/'.repeat(40) + 'x')).toContain('levels deep');
    expect(sitePathProblem('x'.repeat(2000))).toContain('longer than');
  });
  it('refuses what is not a string', () => expect(sitePathProblem(3)).toContain('not a string'));
});
