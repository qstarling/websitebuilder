import { describe, expect, it } from 'vitest';
import { addContentItem, createEmptyDocument, updateContentItem, type SiteDocument } from '@portfolio-blog/document';
import type { PublishIssue } from '@portfolio-blog/publisher';
import { groupAltWarnings } from './publish-state';

describe('groupAltWarnings', () => {
  it('counts the images without alt text and names each place they are in once, leaving the other warnings', () => {
    const empty: SiteDocument = { ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } } };
    const added = addContentItem(empty, 'posts');
    const doc = updateContentItem(added.document, 'posts', added.item.id, { title: 'Ferns' });
    const alt = (about: Partial<PublishIssue>): PublishIssue => ({ code: 'missing-alt', message: 'No alt text.', ...about });
    const other: PublishIssue = { code: 'invalid-url', message: 'A bad link.', pageId: 'home' };
    const warnings = [
      alt({ pageId: 'home', nodeId: 'a' }),
      other,
      alt({ pageId: 'home', nodeId: 'b' }),
      alt({ collection: 'posts', contentId: added.item.id }),
      alt({}),
    ];
    expect(groupAltWarnings(doc, warnings)).toEqual({ missingAlt: 4, places: ['Home', 'Ferns', 'The site header or footer'], others: [other] });
    expect(groupAltWarnings(doc, [other])).toEqual({ missingAlt: 0, places: [], others: [other] });
  });

  it('names two places with the same title apart, by their routes', () => {
    let doc: SiteDocument = { ...createEmptyDocument(), pages: { home: { id: 'home', route: '/', title: 'Home' } } };
    const first = addContentItem(doc, 'posts', { title: 'Ferns' });
    const second = addContentItem(first.document, 'posts', { title: 'Ferns' });
    doc = second.document;
    const alt = (contentId: string): PublishIssue => ({ code: 'missing-alt', message: 'No alt text.', collection: 'posts', contentId });
    const warnings = [alt(first.item.id), alt(second.item.id), alt(first.item.id)];
    expect(groupAltWarnings(doc, warnings)).toEqual({
      missingAlt: 3,
      places: [`Ferns (${first.item.route})`, `Ferns (${second.item.route})`],
      others: [],
    });
    expect(first.item.route).not.toBe(second.item.route);
  });
});
