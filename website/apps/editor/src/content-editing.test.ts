import { describe, expect, it } from 'vitest';
import { addContentItem, createEmptyDocument, setContentListing, updateContentItem, type SiteDocument } from '@portfolio-blog/document';
import { dateInputValue, isAbsoluteHttpUrl, parseTags, routeForTitle, withDate } from './content-editing';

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
