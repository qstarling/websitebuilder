/**
 * The account side of the editor, loaded only when the page names an account server (`<meta name="pb-api">`, see
 * api/endpoint.ts): the session, syncing the open project (sync.ts), and the account menu, configurations,
 * history and upload dialogs. App.tsx holds what it returns and shows its parts; without a server none of this
 * is fetched, and the editor is local-only.
 */

import { Show, createEffect, createMemo, createSignal, on, onCleanup, type Accessor, type JSX } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { createApiClient } from './api/client';
import { MAIN_CONFIGURATION, createRemoteProjects, type ProjectSummary } from './api/remote-projects';
import type { AccountSite } from './account-hosting';
import { createAccountState, type Session } from './account-state';
import { dialogOf } from './account-ui';
import { createAccountHosting, knownScopes } from './api-tokens';
import { AccountMenu } from './AccountMenu';
import { ConfigurationsMenu } from './ConfigurationsMenu';
import { HistoryPanel } from './HistoryPanel';
import { NOTICE_MS, type Notices } from './notices';
import { OnDemandPanel, onDemand } from './on-demand';
import { AccountTrash, ProjectBadge, RemoteProjectsSection } from './ProjectsRemote';
import { latest } from './remote-list';
import { INDEX_KEY, type ProjectMeta, type ProjectStore, type RemoteLink, type StorageLike } from './projects';
import type { RemoteConflictActions } from './saving';
import { createProjectSync, type ProjectSync } from './sync';
import { UploadLocalDialog } from './UploadLocalDialog';
import './account.css';

export interface PlatformDeps {
  /** The API's same-origin path, `/api/v1`. */
  base: string;
  store: ProjectStore;
  storage: StorageLike;
  project: Accessor<ProjectMeta>;
  /** Whether the tab holds edits not yet saved locally, or a drag is in progress. */
  editing(): boolean;
  flushSave(): void;
  /** Shows a document from the account in place of the open one, an Undo away; it is saved already as `meta`. */
  replaceDocument(doc: SiteDocument, meta: ProjectMeta): void;
  openInEditor(meta: ProjectMeta, doc: SiteDocument): void;
  refreshProjects(): void;
  setSyncStatus(text: string | null): void;
  setRemoteConflict(kind: 'remote-newer' | 'remote-deleted' | null, actions?: RemoteConflictActions | null): void;
  notices: Notices;
}

/** Where "Not now" on the upload offer is remembered, per account. */
const UPLOAD_DISMISSED_KEY = 'portfolio-builder-upload-dismissed:';

/**
 * The account dialog that is open; recovery codes, after a new account, lead on to signing it in; `cliLogin` approves
 * a `pb login`, by its code; `siteDomains` is a site's domains, going `back` to the account dialog when opened from it,
 * else focusing `returnFocus`'s element as they close; `siteMembers` is a site's members, opened from the account
 * dialog and going back to it.
 */
export type PlatformDialog =
  | 'signIn' | 'account' | 'history' | 'upload'
  | { recoveryCodes: string[]; after?: Session }
  | { cliLogin: string }
  | { siteDomains: AccountSite; back?: 'account'; returnFocus?: () => HTMLElement | undefined }
  | { siteMembers: AccountSite; back: 'account' };

/**
 * Which of a site's dialogs closed back to the account dialog, so its Sites section focuses the button that opened it,
 * and says `message` once: the notices are inert behind the modal account dialog.
 */
export interface SitesReturn {
  name: string;
  kind: 'domains' | 'members';
  message?: string;
}

/** A site's domains, and its members, fetched the first time they are opened. */
const siteDomainsDialog = onDemand(() => import('./SiteDomainsDialog').then((module) => module.default), 'The domains dialog');
const siteMembersDialog = onDemand(() => import('./SiteMembersDialog').then((module) => module.default), 'The members dialog');

/** The query parameters of the address `pb login` prints: `?cli-login=CODE`, and `&scope=ID` for each scope it asks for. */
const CLI_LOGIN_PARAM = 'cli-login';
const SCOPE_PARAM = 'scope';

export type Platform = ReturnType<typeof startPlatform>;

/**
 * In development only, `globalThis.__pbSyncDelayMs` shortens the pause before a push, so the browser tests need not
 * wait out the real 3 seconds. Production builds drop this, as `import.meta.env.DEV` is false there.
 */
function testPushDelay(): number | undefined {
  if (!import.meta.env.DEV) return undefined;
  const delay = (globalThis as { __pbSyncDelayMs?: unknown }).__pbSyncDelayMs;
  return typeof delay === 'number' ? delay : undefined;
}

export function startPlatform(deps: PlatformDeps) {
  const api = createApiClient({ base: deps.base });
  const remote = createRemoteProjects(api);
  const account = createAccountState(api);
  const [sync, setSync] = createSignal<ProjectSync | null>(null);
  const [dialog, setDialog] = createSignal<PlatformDialog | null>(null);
  /** The account's projects, as the Projects dialog last read them; emptied when another account (or none) signs in. */
  const [accountProjects, setAccountProjects] = createSignal<ProjectSummary[]>([]);
  const userId = createMemo(() => account.user()?.id ?? null);
  createEffect(on(userId, () => setAccountProjects([]), { defer: true }));
  const readAccountProjects = latest(() => remote.listAllProjects());
  const refreshAccountProjects = async () => {
    const reader = userId();
    const list = await readAccountProjects();
    if (list && userId() === reader) setAccountProjects(list);
  };
  /** Bumped when a project's link changes, so what shows the link reads it again. */
  const [linkVersion, setLinkVersion] = createSignal(0);
  const [online, setOnline] = createSignal(navigator.onLine);

  /** The deploy and upload tokens of the signed-in account, for publishing and uploads (account-hosting.ts). */
  const hosting = createAccountHosting(api, (site, returnFocus) => setDialog({ siteDomains: site, returnFocus }));
  /** The site whose domains or members were closed back to the account dialog, until its Sites section takes it. */
  let sitesReturn: SitesReturn | null = null;
  function closeSiteDialog(site: AccountSite, kind: SitesReturn['kind'], back?: 'account', message?: string) {
    if (back) sitesReturn = { name: site.name, kind, message };
    setDialog(back ?? null);
  }

  /** A `pb login` waiting for approval, from the page's address, until it is shown. */
  const query = new URLSearchParams(location.search);
  const cliLogin = query.get(CLI_LOGIN_PARAM) ?? '';
  /** The scopes the login asked for, pre-checked on its approval; only known ones, and none if it asked for none. */
  const cliLoginScopes = query.has(SCOPE_PARAM) ? knownScopes(query.getAll(SCOPE_PARAM)) : undefined;
  let cliLoginPending = cliLogin !== '';
  /** Shows the pending `pb login`'s approval, once; whether there was one. */
  function showCliLogin(): boolean {
    const shown = dialog();
    if (!cliLoginPending && !(typeof shown === 'object' && shown !== null && 'cliLogin' in shown)) return false;
    cliLoginPending = false;
    setDialog({ cliLogin });
    return true;
  }
  createEffect(on(() => account.state().kind, (kind) => {
    if (!cliLoginPending) return;
    if (kind === 'signedIn') showCliLogin();
    // Signed out: sign in first, and the approval follows.
    else if (kind === 'signedOut' && dialog() === null) setDialog('signIn');
  }));
  /** Closes the CLI approval and takes its code out of the address, so a reload does not show it again. */
  function cliLoginDone() {
    const url = new URL(location.href);
    url.searchParams.delete(CLI_LOGIN_PARAM);
    url.searchParams.delete(SCOPE_PARAM);
    history.replaceState(history.state, '', url);
    setDialog(null);
  }

  const announce = (message: string, tone: 'info' | 'error' = 'info') =>
    deps.notices.show({ message, tone }, tone === 'info' ? NOTICE_MS : undefined);
  const linkChanged = () => {
    setLinkVersion((n) => n + 1);
    deps.refreshProjects();
  };

  /** The open project's link to the signed-in account, read again whenever a link changes. */
  const link = () => {
    linkVersion();
    const user = account.user();
    const current = deps.store.get(deps.project().id)?.remote;
    return current && user && current.userId === user.id ? current : null;
  };

  /** Whether the open project is being synced with the signed-in account now. */
  const synced = () => sync() !== null && link() !== null;

  /** Starts syncing as `userId`, or stops (null): a recovery session, or nobody, has no projects. */
  createEffect(on(() => {
    const state = account.state();
    return state.kind === 'signedIn' ? state.session.user.id : null;
  }, (userId) => {
    sync()?.stop();
    setSync(null);
    if (userId === null) return;
    const started = createProjectSync({
      remote,
      store: deps.store,
      userId,
      project: deps.project,
      editing: deps.editing,
      flushSave: deps.flushSave,
      showRemote: deps.replaceDocument,
      openProject: deps.openInEditor,
      setStatus: deps.setSyncStatus,
      setConflict: deps.setRemoteConflict,
      announce,
      signedOut: () => {
        account.signedOut();
        announce('You were signed out, so projects are no longer syncing. Sign in again to sync them.', 'error');
      },
      linkChanged,
      locks: navigator.locks ?? null,
      pushDelayMs: testPushDelay(),
    });
    setSync(started);
    void started.start();
  }));

  const onStorage = (event: StorageEvent) => {
    if (event.key === INDEX_KEY || event.key === null) setLinkVersion((n) => n + 1);
  };
  const onFocus = () => {
    if (account.state().kind === 'unavailable') void account.refresh();
  };
  const onOnline = () => setOnline(true);
  const onOffline = () => setOnline(false);
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  onCleanup(() => {
    sync()?.stop();
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
  });
  void account.refresh();

  /** Local projects that are in no account yet: what the upload dialog offers. */
  const unlinked = () => deps.store.list().filter((meta) => !meta.remote);

  /** After an interactive sign-in: the account is shown, and local projects are offered for upload once. */
  function signedIn(session: Session) {
    account.apply(session);
    announce(`Signed in as ${session.user.displayName}.`);
    if (session.recovery) {
      setDialog('account');
      return;
    }
    // A `pb login` the address asked to approve comes first.
    if (showCliLogin()) return;
    setDialog(null);
    let dismissed = false;
    try {
      dismissed = deps.storage.getItem(UPLOAD_DISMISSED_KEY + session.user.id) !== null;
    } catch {
      // Unreadable storage only means the offer is made again.
    }
    if (!dismissed && unlinked().length > 0) setDialog('upload');
  }

  /** "Not now" on the upload offer: not offered again to this account on this device. */
  function dismissUpload() {
    const user = account.user();
    try {
      if (user) deps.storage.setItem(UPLOAD_DISMISSED_KEY + user.id, '1');
    } catch {
      // Remembering is a convenience; the dialog still closes.
    }
    setDialog(null);
  }

  async function signOut() {
    try {
      await api.request('POST', '/auth/logout', { body: {} });
    } catch {
      // Signed out here whatever the server said: the cookie is cleared or no longer works.
    }
    account.signedOut();
    setDialog(null);
    announce('Signed out. Your projects stay on this device, and the editor keeps working without an account.');
  }

  /** Downloads an account project this device does not have, keeps it, and opens it. */
  async function openRemote(projectId: string, name: string) {
    const user = account.user();
    if (!user) return;
    const fetched = await remote.getDocument(projectId, MAIN_CONFIGURATION);
    if (!fetched) return;
    const meta = deps.store.create(name, fetched.doc, {
      userId: user.id, projectId, configuration: MAIN_CONFIGURATION, head: fetched.head, syncedLocalRevision: 1,
    });
    linkChanged();
    deps.openInEditor(meta, fetched.doc);
  }

  const context: PlatformContext = {
    api,
    remote,
    account,
    sync,
    link,
    online,
    dialog,
    setDialog,
    announce,
    signedIn,
    signOut,
    dismissUpload,
    unlinked,
    openRemote,
    accountProjects,
    refreshAccountProjects,
    store: deps.store,
    project: deps.project,
    openInEditor: deps.openInEditor,
    flushSave: deps.flushSave,
    linkChanged,
    cliLoginScopes,
    cliLoginDone,
    takeSitesReturn() {
      const site = sitesReturn;
      sitesReturn = null;
      return site;
    },
  };

  /** Whether the account UI shows at all: a server that cannot be reached hides it. */
  const shown = () => !['loading', 'unavailable'].includes(account.state().kind);

  return {
    /** The top bar's account part: the configuration switcher and History for a synced project, and the account menu. */
    TopBar(): JSX.Element {
      return (
        <Show when={shown()}>
          <div class="account-bar">
            <Show when={synced() && link()}>
              {(current) => (
                <>
                  <ConfigurationsMenu platform={context} link={current()} />
                  <button class="button ghost" onClick={() => setDialog('history')}>History</button>
                </>
              )}
            </Show>
            <AccountMenu platform={context} />
          </div>
          <Show when={dialog() === 'history' && link()}>
            {(current) => <HistoryPanel platform={context} link={current()} onClose={() => setDialog(null)} />}
          </Show>
          <Show when={dialog() === 'upload'}>
            <UploadLocalDialog platform={context} />
          </Show>
          <Show when={dialogOf(dialog(), 'siteDomains')} keyed>
            {(shown) => (
              <OnDemandPanel
                component={siteDomainsDialog}
                props={{
                  api,
                  site: shown.siteDomains,
                  onClose: () => closeSiteDialog(shown.siteDomains, 'domains', shown.back),
                  returnFocus: shown.returnFocus,
                }}
                what="domains dialog"
              />
            )}
          </Show>
          <Show when={dialogOf(dialog(), 'siteMembers')} keyed>
            {(shown) => (
              <OnDemandPanel
                component={siteMembersDialog}
                props={{
                  api,
                  site: shown.siteMembers,
                  me: account.user()?.username ?? '',
                  onClose: () => closeSiteDialog(shown.siteMembers, 'members', shown.back),
                  onLeft: () => closeSiteDialog(shown.siteMembers, 'members', shown.back, `You are no longer in ${shown.siteMembers.name}.`),
                }}
                what="members dialog"
              />
            )}
          </Show>
        </Show>
      );
    },
    /** A project row's badge in the Projects dialog, and its Upload button. */
    Badge: (props: { meta: ProjectMeta }) => <Show when={sync()}><ProjectBadge platform={context} meta={props.meta} /></Show>,
    /** The Projects dialog's list of account projects this device does not have. */
    RemoteSection: () => <Show when={sync()}><RemoteProjectsSection platform={context} /></Show>,
    /** The account's deleted projects, in the Projects dialog's Recently deleted. */
    TrashSection: () => <Show when={sync()}><AccountTrash platform={context} /></Show>,
    /** A local save landed: sync sends it once saves pause. */
    saved: () => sync()?.saved(),
    /** Another project opened. */
    opened: () => sync()?.opened(),
    dialogOpen: () => dialog() !== null,
    /** Whether the open project is being synced now, so has the account's history (TopBar) in place of the device's. */
    synced,
    /** Publishing's and uploads' tokens, while someone is fully signed in. */
    hosting: () => (account.state().kind === 'signedIn' ? hosting : null),
  };
}

export type PlatformContext = {
  api: ReturnType<typeof createApiClient>;
  remote: ReturnType<typeof createRemoteProjects>;
  account: ReturnType<typeof createAccountState>;
  sync: Accessor<ProjectSync | null>;
  link(): RemoteLink | null;
  online: Accessor<boolean>;
  dialog: Accessor<PlatformDialog | null>;
  setDialog(dialog: PlatformDialog | null): void;
  announce(message: string, tone?: 'info' | 'error'): void;
  signedIn(session: Session): void;
  signOut(): Promise<void>;
  dismissUpload(): void;
  unlinked(): ProjectMeta[];
  openRemote(projectId: string, name: string): Promise<void>;
  accountProjects: Accessor<ProjectSummary[]>;
  /** Reads the account's projects again. */
  refreshAccountProjects(): Promise<void>;
  store: ProjectStore;
  project: Accessor<ProjectMeta>;
  openInEditor(meta: ProjectMeta, doc: SiteDocument): void;
  flushSave(): void;
  linkChanged(): void;
  /** The scopes the pending `pb login` asked for (`&scope=`), which its approval pre-checks; undefined if it named none. */
  cliLoginScopes: readonly string[] | undefined;
  cliLoginDone(): void;
  /** The site whose domains or members were just closed back to the account dialog, once: its button gets focus. */
  takeSitesReturn(): SitesReturn | null;
};
