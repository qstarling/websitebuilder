/**
 * A pb-api of fixtures in the page, for browser tests of the account UI that need no Go (a11y.browser.test.ts): the
 * account "avery", signed in, with a passkey, two sessions, a token, a site she owns and one she edits (with
 * members and domains), two projects of hers (one in no site, one deleted) and a history. The fixtures are typed
 * with the editor's own API types, so they cannot drift from what the editor reads without failing to compile.
 * account.browser.test.ts checks the same dialogs against the real pb-api.
 */
import type { Page, Route } from 'playwright';
import type { SessionRow } from '../AccountDialog';
import type { AccountSite } from '../account-hosting';
import type { Session } from '../account-state';
import type { ApiToken } from '../api-tokens';
import type { Configuration, DeletedProject, ProjectSummary, Revision } from '../api/remote-projects';
import type { DomainView } from '../api/site-domains';
import type { SiteDetail } from '../api/site-members';
import type { Passkey } from '../passkeys';
import { makeStarterDocument } from '../starter-documents';

const AT = '2026-12-01T10:00:00Z';
const HEAD = 'rev_2';

const session: Session = {
  user: { id: 'usr_avery', username: 'avery', displayName: 'Avery', isAdmin: false },
  csrfToken: 'csrf',
  recovery: false,
  authenticatedAt: AT,
};

const passkeys: Passkey[] = [
  { id: 'pk_1', name: 'Laptop', createdAt: AT, lastUsedAt: AT, backupEligible: true, backupState: true, transports: ['internal'] },
];

const sessions: SessionRow[] = [
  { id: 'ses_1', current: true, recovery: false, lastSeenAt: AT, userAgent: 'Firefox on Linux', ipPrefix: '192.0.2.0/24' },
  { id: 'ses_2', current: false, recovery: false, lastSeenAt: AT, userAgent: 'Safari on iOS', ipPrefix: '198.51.100.0/24' },
];

const tokens: ApiToken[] = [
  { id: 'tok_1', name: 'CI deploys', scopes: ['deploy'], allSites: false, sites: ['avery-blog'], createdAt: AT, expiresAt: '2027-03-01T10:00:00Z', lastUsedAt: null },
];

const sites: AccountSite[] = [{ name: 'avery-blog', role: 'owner' }, { name: 'team-notes', role: 'editor' }];

const siteDetails: Record<string, SiteDetail> = {
  'avery-blog': {
    id: 'site_1', name: 'avery-blog', role: 'owner', createdAt: AT,
    members: [{ username: 'avery', role: 'owner' }, { username: 'bob', role: 'editor' }],
  },
  'team-notes': {
    id: 'site_2', name: 'team-notes', role: 'editor', createdAt: AT,
    members: [{ username: 'sam', role: 'owner' }, { username: 'avery', role: 'editor' }],
  },
};

const domain = (name: string, status: DomainView['status']): DomainView => ({
  domain: name, displayDomain: name, status, primary: status === 'verified',
  txt: { name: `_pb-verify.${name}`, value: 'pb-verify=abcdefghijklmnopqrstuvwxyz' },
  target: { cname: 'sites.example.net' },
  createdAt: AT, verifiedAt: status === 'verified' ? AT : null, checkedAt: AT, failingSince: null, lapsedAt: null,
  problem: status === 'pending' ? 'txt-missing' : null,
});
const domains: DomainView[] = [domain('www.example.org', 'verified'), domain('example.org', 'pending')];

const projects: ProjectSummary[] = [
  { id: 'prj_studio', name: 'Studio', siteId: null, owner: true, updatedAt: AT, configurations: [{ name: 'main', revisionId: HEAD, updatedAt: AT }] },
  { id: 'prj_notes', name: 'Team notes', siteId: 'site_2', owner: false, updatedAt: AT, configurations: [{ name: 'main', revisionId: 'rev_9', updatedAt: AT }] },
];

const deleted: DeletedProject[] = [
  { id: 'prj_old', name: 'Old portfolio', siteId: 'site_1', deletedAt: AT, purgeAt: '2026-12-31T10:00:00Z', bytesUsed: 2048 },
];

const configurations: Configuration[] = [{ name: 'main', revisionId: HEAD, updatedBy: 'avery', updatedAt: AT }];

const revision = (id: string, kind: Revision['kind']): Revision => ({
  id, projectId: 'prj_studio', configurationId: 'cfg_main', sha256: '0'.repeat(64), size: 1024, schemaVersion: 1,
  authorId: 'usr_avery', kind, createdAt: AT,
});
const revisions: Revision[] = [revision(HEAD, 'autosave'), revision('rev_1', 'import')];

const items = <T>(list: T[]) => ({ items: list });

/** What each GET answers, by its path under /api/v1. */
const answers: [RegExp, (match: RegExpMatchArray) => unknown][] = [
  [/^\/session$/, () => session],
  [/^\/account\/passkeys$/, () => items(passkeys)],
  [/^\/account\/sessions$/, () => items(sessions)],
  [/^\/account\/tokens$/, () => items(tokens)],
  [/^\/sites$/, () => items(sites)],
  [/^\/sites\/([^/]+)$/, (match) => siteDetails[match[1]!]],
  [/^\/sites\/[^/]+\/domains$/, () => items(domains)],
  [/^\/projects$/, () => items(projects)],
  [/^\/projects\/deleted$/, () => items(deleted)],
  [/^\/projects\/prj_studio\/configurations$/, () => items(configurations)],
  [/^\/projects\/prj_studio\/revisions$/, () => items(revisions)],
];

const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The document of Studio's main configuration, at HEAD; unchanged (304) for a request that already has it. */
function studioDocument(route: Route) {
  const headers = { ETag: `"${HEAD}"` };
  if (route.request().headers()['if-none-match'] === `"${HEAD}"`) return route.fulfill({ status: 304, headers });
  return route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(makeStarterDocument()) });
}

/**
 * Answers the page's /api/v1 requests. Anything the fixtures do not cover is answered 404 and listed in `unhandled`,
 * which a test expects to be empty, so a dialog that starts asking for more is noticed.
 */
export async function fakeAccountServer(page: Page): Promise<{ unhandled: string[] }> {
  const unhandled: string[] = [];
  await page.route('**/api/v1/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, '');
    if (request.method() === 'GET' && path === '/projects/prj_studio/configurations/main/document') return studioDocument(route);
    for (const [pattern, answer] of request.method() === 'GET' ? answers : []) {
      const match = pattern.exec(path);
      if (match) return json(route, 200, answer(match));
    }
    unhandled.push(`${request.method()} ${path}`);
    return json(route, 404, { error: { code: 'not-found', message: 'There is nothing at this address.' } });
  });
  return { unhandled };
}

/** Serves the editor at `url` with the meta that names its account server, as pb-api's own page would. */
export async function withApiMeta(page: Page, url: string): Promise<void> {
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace('<head>', '<head><meta name="pb-api" content="/api/v1">');
    await route.fulfill({ response, body: html });
  });
}
