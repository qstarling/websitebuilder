import { describe, expect, it } from 'vitest';
import { escapeCssString, escapeHtml, normalizeBasePath, sanitizeUrl, trimTrailingSlashes, withBasePath } from './escape.js';

describe('escapeHtml', () => {
  it('escapes the five characters that matter in content and quoted attributes', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });

  it('leaves ordinary text alone', () => {
    expect(escapeHtml('Avery Stone — designer')).toBe('Avery Stone — designer');
  });

  it('does not double-escape already-escaped input (it is not idempotent by design)', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });
});

describe('escapeCssString', () => {
  it('escapes quotes, backslashes and angle brackets so a string cannot end early or close <style>', () => {
    const escaped = escapeCssString('a"b\\c</style>');
    expect(escaped).not.toMatch(/["<>]/);
    expect(escaped).toBe('a\\22 b\\5c c\\3c /style\\3e ');
  });

  it('escapes newlines and other control characters', () => {
    expect(escapeCssString('a\nb\u0000c')).toBe('a\\a b\\0 c');
  });
});

describe('sanitizeUrl', () => {
  it.each([
    'https://example.com/a?b=c#d',
    'http://example.com',
    'mailto:me@example.com',
    'tel:+15555550123',
    '/work/brand-system',
    './img/a.png',
    '../a.png',
    '#contact',
    '?page=2',
    '//cdn.example.com/a.png',
    'img/a.png',
  ])('allows %s', (url) => {
    expect(sanitizeUrl(url)).toBe(url);
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0001javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml;base64,AAAA',
    'file:///etc/passwd',
    'blob:https://example.com/x',
  ])('rejects %j', (url) => {
    expect(sanitizeUrl(url)).toBeNull();
  });

  it('rejects empty and non-string values', () => {
    expect(sanitizeUrl('')).toBeNull();
    expect(sanitizeUrl('   ')).toBeNull();
    expect(sanitizeUrl(undefined)).toBeNull();
    expect(sanitizeUrl(42)).toBeNull();
    expect(sanitizeUrl({ toString: () => 'https://example.com' })).toBeNull();
  });

  it('trims surrounding whitespace from a good URL', () => {
    expect(sanitizeUrl('  https://example.com  ')).toBe('https://example.com');
  });
});

describe('normalizeBasePath', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['  /  ', ''],
    ['/blog', '/blog'],
    ['blog', '/blog'],
    ['/blog/', '/blog'],
    ['//blog//', '/blog'],
    ['///a/b///', '/a/b'],
    [' \t/blog/\n', '/blog'],
    ['/a/b-c/d_e.f~g', '/a/b-c/d_e.f~g'],
    ['/caf%C3%A9', '/caf%C3%A9'],
  ])('normalises %j to %j', (raw, expected) => {
    expect(normalizeBasePath(raw)).toBe(expected);
  });

  it.each([
    '/a/../b', '/..', '/.', '/a//b', '/a b', '/a?x=1', '/a#x', 'https://example.com/a', '/a\\b',
    '/a"b', '/<script>', '/%zz', '/caf\u00e9', '//', '///', '/ /', '//a//b//', 7, null, undefined,
  ])('rejects %j', (raw) => {
    expect(normalizeBasePath(raw)).toBeNull();
  });

  // CPU time rather than wall time, like the parser's complexity tests: a quadratic regression costs CPU.
  const cpuMs = () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };

  it.each([
    ['a run of slashes between segments', `a${'/'.repeat(100_000)}a`, null],
    ['a run of slashes before a final segment', `${'/'.repeat(100_000)}a`, '/a'],
    ['slashes on both ends', `${'/'.repeat(50_000)}a${'/'.repeat(50_000)}`, '/a'],
    ['only slashes and spaces', `${'/ '.repeat(50_000)}`, null],
  ])('handles 100,000 characters of %s quickly', (_name, raw, expected) => {
    const start = cpuMs();
    expect(normalizeBasePath(raw)).toBe(expected);
    // About a millisecond; the old /\/+$/ took seconds on the first of these.
    expect(cpuMs() - start).toBeLessThan(500);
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

describe('withBasePath', () => {
  it.each([
    ['/', '/blog/'],
    ['/about', '/blog/about'],
    ['/img/a.png?v=2#top', '/blog/img/a.png?v=2#top'],
  ])('prefixes the root-relative URL %j', (url, expected) => {
    expect(withBasePath(url, '/blog')).toBe(expected);
  });

  it.each(['https://example.com/about', 'mailto:a@b.c', '//cdn.example.com/a.png', '/\\evil.example', 'about', './about', '../x', '#top', '?q=1'])(
    'leaves %j alone',
    (url) => {
      expect(withBasePath(url, '/blog')).toBe(url);
    },
  );

  it('changes nothing at the domain root', () => {
    expect(withBasePath('/about', '')).toBe('/about');
  });
});
