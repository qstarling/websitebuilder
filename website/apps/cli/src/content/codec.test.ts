import { describe, expect, it } from 'vitest';
import type { ContentItem } from '@portfolio-blog/document';
import { canonicalBody, changedFields, fileToItem, itemToFile, normalizeText } from './codec.js';

const item: ContentItem = {
  id: 'post-1', route: '/blog/hello', title: 'Hello', excerpt: 'Hi there', tags: ['news', 'TypeScript'],
  publishedAt: '2026-11-02T10:30:00+01:00', body: '# Hi\n\n---\n\nText.', coverImage: { alt: 'A fern', assetId: 'img-1' },
};

const FILE = `---
id: "post-1"
title: "Hello"
route: "/blog/hello"
publishedAt: "2026-11-02T10:30:00+01:00"
excerpt: "Hi there"
tags: ["news", "TypeScript"]
coverImage:
  assetId: "img-1"
  alt: "A fern"
---

# Hi

---

Text.
`;

const read = (text: string, ignoreUnknown = false) => fileToItem(text, 'posts/hello.md', { ignoreUnknown });

describe('itemToFile', () => {
  it('writes the front matter in a fixed order, then the body, with one final newline', () => {
    expect(itemToFile(item)).toBe(FILE);
  });

  it('writes null for a missing excerpt and date, [] for missing tags, and nothing after an empty body', () => {
    expect(itemToFile({ id: 'd', route: '/d', title: 'D', body: '\n\n' })).toBe(
      '---\nid: "d"\ntitle: "D"\nroute: "/d"\npublishedAt: null\nexcerpt: null\ntags: []\n---\n',
    );
  });

  it('is what it reads (R2)', () => {
    for (const text of [FILE, itemToFile({ id: 'd', route: '/d', title: 'D', body: '' })]) {
      const { file } = read(text);
      expect(itemToFile({ ...file!.item } as ContentItem)).toBe(text);
    }
  });
});

describe('fileToItem', () => {
  it('reads the item, with the line of each key', () => {
    const { file, errors, warnings } = read(FILE);
    expect([errors, warnings]).toEqual([[], []]);
    expect(file).toEqual({ path: 'posts/hello.md', item: { ...item, coverImage: { assetId: 'img-1', alt: 'A fern' } }, lines: expect.objectContaining({ id: 2, route: 4, coverImage: 8 }) });
  });

  it('reads CRLF line ends and a BOM as the same item, and keeps a lone CR', () => {
    const windows = `\uFEFF${FILE.replace(/\n/g, '\r\n').replace('Text.', 'Te\rxt.')}`;
    expect(read(windows).file!.item.body).toBe('# Hi\n\n---\n\nTe\rxt.');
  });

  it('leaves out what the file leaves out, and keeps nulls and empty lists', () => {
    expect(read('---\ntitle: T\nroute: /t\n---\nBody').file!.item).toEqual({ title: 'T', route: '/t', body: 'Body' });
    expect(read('---\ntitle: T\nroute: /t\nexcerpt: ~\ntags: []\npublishedAt:\n---\n').file!.item).toEqual({
      title: 'T', route: '/t', excerpt: null, tags: [], publishedAt: null, body: '',
    });
  });

  it('drops blank lines around the body, but not a --- line inside it', () => {
    expect(read('---\ntitle: T\n---\n\n\n  \nA\n---\nB\n\n\n').file!.item.body).toBe('A\n---\nB');
  });

  it('refuses unknown keys, or drops them with ignoreUnknown', () => {
    const text = '---\ntitle: T\ntilte: oops\ndate: 2026-01-01\n---\n';
    const strict = read(text);
    expect(strict.errors.map((issue) => [issue.line, issue.code])).toEqual([[3, 'unknown-key'], [4, 'unknown-key']]);
    expect(strict.errors[0]!.message).toContain('--ignore-unknown');
    const loose = read(text, true);
    expect([loose.errors, loose.warnings.length, loose.file!.item]).toEqual([[], 2, { title: 'T', body: '' }]);
  });

  it('refuses __proto__ as a key like any other unknown one, never as the prototype', () => {
    for (const text of ['---\n__proto__: x\n---\n', '---\n__proto__:\n  title: Sneaky\n---\n', '---\ncoverImage:\n  alt: A\n  __proto__:\n---\n']) {
      const { errors, file } = read(text);
      expect(errors.map((issue) => issue.code)).toEqual(text.startsWith('---\ncover') ? [] : ['unknown-key']);
      expect(Object.getPrototypeOf(file!.item)).toBe(Object.prototype);
      expect((file!.item as { title?: string }).title).toBeUndefined();
      if (file!.item.coverImage) expect(Object.keys(file!.item.coverImage)).toEqual(['alt', '__proto__']);
    }
  });

  it.each(['2026-01-05', '2026-01-05T09:00:00', '2026-01-05 09:00'])('refuses the date %s, which has no time or offset', (date) => {
    const { errors } = read(`---\ntitle: T\npublishedAt: ${date}\n---\n`);
    expect(errors).toEqual([expect.objectContaining({ line: 3, code: 'bad-date', message: expect.stringContaining('2026-01-05T09:00:00+01:00') })]);
  });

  it('takes a date with Z or an offset, as written', () => {
    for (const date of ['2026-01-05T09:00:00Z', '2026-11-02 10:30:00.5z', '1990-12-31T15:59:60-08:00']) {
      expect(read(`---\npublishedAt: "${date}"\n---\n`)).toMatchObject({ errors: [], file: { item: { publishedAt: date } } });
    }
  });

  it('reports a front matter it cannot read, with its line', () => {
    expect(read('---\ntitle: [a\n---\n')).toEqual({ file: null, warnings: [], errors: [{ path: 'posts/hello.md', line: 2, code: 'front-matter', message: expect.stringContaining('not closed') }] });
  });
});

describe('canonical form', () => {
  it('ignores CRLF and blank lines around the body, and treats absent as null or []', () => {
    expect(canonicalBody('\r\n \nA\r\nB\n\t\n')).toBe('A\nB');
    expect(normalizeText('\uFEFFa\r\nb\r')).toBe('a\nb\r');
    const stored: ContentItem = { id: 'a', route: '/a', title: 'A', body: 'x\r\n', excerpt: null, tags: [], coverImage: { url: 'https://e.com/a.jpg', alt: '' } };
    expect(changedFields(stored, { id: 'a', route: '/a', title: 'A', body: '\nx', coverImage: { alt: '', url: 'https://e.com/a.jpg' } })).toEqual([]);
    // A key a cover should not have is a change, which the schema check then refuses.
    const typo = { ...stored, coverImage: { ...stored.coverImage, decortive: true } as unknown as ContentItem['coverImage'] };
    expect(changedFields(stored, typo)).toEqual(['coverImage']);
    expect(changedFields(stored, { id: 'a', route: '/b', title: 'A', body: 'y', tags: ['t'], publishedAt: '2026-01-01T00:00:00Z' })).toEqual([
      'route', 'publishedAt', 'tags', 'coverImage', 'body',
    ]);
  });
});
