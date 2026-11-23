import { describe, expect, it } from 'vitest';
import { escapeCssString, escapeHtml, sanitizeUrl } from './escape.js';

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
