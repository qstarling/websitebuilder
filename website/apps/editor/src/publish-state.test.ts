import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import { addContentItem, createEmptyDocument, updateContentItem, type SiteDocument } from '@portfolio-blog/document';
import type { PublishIssue } from '@portfolio-blog/publisher';
import { SITE_NAME_RULE, type AccountHosting, type AccountSite } from './account-hosting';
import { memoryStorage } from './projects';
import { createPublishState, groupAltWarnings } from './publish-state';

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

describe('creating a site', () => {
  /** An account with `existing` sites, whose createSite fails with `refusal` when one is given. */
  function account(existing: AccountSite[], refusal?: string) {
    const sites = [...existing];
    const created: string[] = [];
    const opened: { site: AccountSite; returnFocus?: () => HTMLElement | undefined }[] = [];
    const hosting: AccountHosting = {
      sites: async () => [...sites],
      createSite: async (name) => {
        if (refusal) throw new Error(refusal);
        created.push(name);
        sites.push({ name, role: 'owner' });
        return { name, role: 'owner' };
      },
      deployToken: async () => { throw new Error('unused'); },
      uploadToken: async () => { throw new Error('unused'); },
      openDomains: (site, returnFocus) => opened.push({ site, returnFocus }),
    };
    return { hosting, created, opened };
  }

  const publishButton = () => undefined;
  const withState = (hosting: AccountHosting, test: (state: ReturnType<typeof createPublishState>) => Promise<void>) =>
    createRoot(async (dispose) => {
      const state = createPublishState({
        storage: memoryStorage(),
        document: createEmptyDocument,
        project: () => ({ id: 'p1', name: 'My site' }),
        setStatus: () => undefined,
        account: () => hosting,
        publishButton,
      });
      try {
        await test(state);
      } finally {
        dispose();
      }
    });

  it('creates the site, reads the sites again, and selects the new one', async () => {
    const { hosting, created } = account([{ name: 'blog', role: 'owner' }]);
    await withState(hosting, async (state) => {
      expect(await state.createSite('notes')).toBe(true);
      expect(created).toEqual(['notes']);
      expect(state.sites()).toEqual([{ name: 'blog', role: 'owner' }, { name: 'notes', role: 'owner' }]);
      expect(state.siteName()).toBe('notes');
      expect(state.siteError()).toBeNull();
      expect(state.creatingSite()).toBe(false);
    });
  });

  it('refuses a name that is not a site name before asking the account', async () => {
    const { hosting, created } = account([]);
    await withState(hosting, async (state) => {
      expect(await state.createSite('Not a name')).toBe(false);
      expect(created).toEqual([]);
      expect(state.siteError()).toBe(SITE_NAME_RULE);
    });
  });

  it('shows why the account refused, and keeps the selected site', async () => {
    const { hosting } = account([], 'A site with that name exists.');
    await withState(hosting, async (state) => {
      const before = state.siteName();
      expect(await state.createSite('blog')).toBe(false);
      expect(state.siteError()).toBe('A site with that name exists.');
      expect(state.siteName()).toBe(before);
      expect(state.creatingSite()).toBe(false);
    });
  });

  it('opens the domains of a site the account owns, closing the report first, and of no other', async () => {
    const { hosting, opened } = account([{ name: 'blog', role: 'owner' }, { name: 'shared', role: 'editor' }]);
    await withState(hosting, async (state) => {
      await state.publish();
      await vi.waitFor(() => expect(state.sites()).not.toBeNull());
      expect(state.report()).not.toBeNull();
      expect(state.ownsSite()).toBe(true);
      state.openDomains();
      // Closing the domains goes back to the Publish button, as the report they replace has gone.
      expect(opened).toEqual([{ site: { name: 'blog', role: 'owner' }, returnFocus: publishButton }]);
      expect(state.report()).toBeNull();
      state.changeSiteName('shared');
      expect(state.ownsSite()).toBe(false);
      state.openDomains();
      expect(opened).toHaveLength(1);
    });
  });
});
