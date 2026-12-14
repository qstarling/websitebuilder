import { describe, expect, it } from 'vitest';
import { addContentItem, createEmptyDocument, setContentListing, setSiteField, updateContentItem, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { escapeHtml, renderMarkdown } from '@portfolio-blog/renderer';
import { dateInputValue, insertAtCaret, isAbsoluteHttpUrl, markdownImage, parseTags, routeForTitle, swapAsset, withAsset, withDate } from './content-editing';

const home = (): SiteDocument => ({ ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } } });

describe('tags', () => {
  it('splits on commas, trims, and drops empties and repeats', () => {
    expect(parseTags(' design, Process,design,, ')).toEqual(['design', 'Process']);
    expect(parseTags('')).toEqual([]);
  });
});

describe('dates', () => {
  it('shows the UTC day of a timestamp, or nothing for a draft', () => {
    expect(dateInputValue('2024-05-01T23:30:00-02:00')).toBe('2024-05-02');
    expect(dateInputValue(null)).toBe('');
  });

  it('moves a timestamp to another day, keeping its time', () => {
    expect(withDate('2024-05-01T10:15:00.000Z', '2023-12-24')).toBe('2023-12-24T10:15:00.000Z');
    expect(withDate(null, '2023-12-24')).toBe('2023-12-24T00:00:00.000Z');
    expect(withDate(null, '2023-02-31')).toBeNull();
    expect(withDate(null, '')).toBeNull();
  });
});

describe('routeForTitle', () => {
  it('lets a draft route made from the title follow a new title', () => {
    const { document, item } = addContentItem(home(), 'posts');
    expect(item.route).toBe('/blog/untitled-post');
    expect(routeForTitle(document, 'posts', item, 'My trip')).toBe('/blog/my-trip');
  });

  it('keeps a hand-set route and the route of a published item', () => {
    const added = addContentItem(home(), 'posts', { title: 'A' });
    const custom = updateContentItem(added.document, 'posts', added.item.id, { route: '/notes/a' });
    expect(routeForTitle(custom, 'posts', { ...added.item, route: '/notes/a' }, 'B')).toBe('/notes/a');
    const published = { ...added.item, publishedAt: '2024-01-01T00:00:00Z' };
    expect(routeForTitle(added.document, 'posts', published, 'B')).toBe('/blog/a');
  });

  it('avoids routes other items use, and follows a moved listing', () => {
    let doc = setContentListing(home(), 'posts', { route: '/writing', title: 'Writing' });
    doc = addContentItem(doc, 'posts', { title: 'Taken' }).document;
    const { document, item } = addContentItem(doc, 'posts', { title: 'Draft' });
    expect(item.route).toBe('/writing/draft');
    expect(routeForTitle(document, 'posts', item, 'Taken')).toBe('/writing/taken-2');
  });
});

describe('isAbsoluteHttpUrl', () => {
  it.each([
    ['https://img.example/a.png', true],
    ['http://img.example', true],
    ['/a.png', false],
    ['https://', false],
    ['javascript:alert(1)', false],
    ['data:image/png;base64,xx', false],
  ])('%s -> %s', (url, expected) => {
    expect(isAbsoluteHttpUrl(url)).toBe(expected);
  });
});

describe('inserting an image', () => {
  it('puts the text at the caret, or in place of the selection, with the caret after it', () => {
    expect(insertAtCaret('world', 0, 0, 'hello ')).toEqual({ text: 'hello world', caret: 6 });
    expect(insertAtCaret('ab', 1, 1, 'X')).toEqual({ text: 'aXb', caret: 2 });
    expect(insertAtCaret('a long b', 2, 6, 'X')).toEqual({ text: 'a X b', caret: 3 });
    // A selection made backwards, or past the end, still lands in the text.
    expect(insertAtCaret('a long b', 6, 2, 'X')).toEqual({ text: 'a X b', caret: 3 });
    expect(insertAtCaret('ab', 9, 9, 'X')).toEqual({ text: 'abX', caret: 3 });
  });

  it('writes an asset image, its alt text escaped', () => {
    expect(markdownImage('A fern', 'img-fern')).toBe('![A fern](asset:img-fern)');
    expect(markdownImage('[x] \\ y]', 'img-a')).toBe('![\\[x\\] \\\\ y\\]](asset:img-a)');
  });

  it('keeps Markdown delimiters in the alt text as text, so the image shows exactly what was entered', () => {
    const alts = ['*fern*', '_fern_', '**big** fern', '~~old~~ fern', '`fern`', '<https://example.com>', 'a [b] \\ c'];
    for (const alt of alts) {
      const html = renderMarkdown(markdownImage(alt, 'img-a'), { basePath: '', warn() {}, resolveAsset: () => ({ src: 'https://img.example/a.png', sources: [] }) });
      expect(html).toContain(`alt="${escapeHtml(alt)}"`);
    }
  });
});

describe('assets of an edit', () => {
  const image = (id: string): AssetRef => ({ id, type: 'image', url: `https://x.test/${id}.png`, width: 64, height: 64 });

  it('adds an asset, replacing one with the same id', () => {
    const doc = withAsset(home(), image('a'));
    expect(doc.assets).toEqual({ a: image('a') });
    const moved = { ...image('a'), url: 'https://x.test/moved.png' };
    expect(withAsset(doc, moved).assets).toEqual({ a: moved });
  });

  it('swaps the old asset for the new one, keeping the old one while something else uses it', () => {
    const withIcon = swapAsset(setSiteField(home(), 'favicon', 'a'), image('a'), undefined);
    const swapped = swapAsset(setSiteField(withIcon, 'favicon', 'b'), image('b'), 'a');
    expect(Object.keys(swapped.assets)).toEqual(['b']);
    // The share image still uses "a", so changing the icon keeps it.
    const shared = setSiteField(withIcon, 'image', 'a');
    expect(Object.keys(swapAsset(setSiteField(shared, 'favicon', 'b'), image('b'), 'a').assets).sort()).toEqual(['a', 'b']);
    // Choosing the same image again keeps it.
    expect(swapAsset(withIcon, image('a'), 'a').assets).toEqual({ a: image('a') });
  });
});
