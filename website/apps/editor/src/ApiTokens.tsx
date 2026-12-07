/**
 * API tokens in the account dialog (list, make one, shown once, revoke), and the screen that approves a `pb login`
 * (opened by the address the CLI prints, `?cli-login=CODE`). Both choose what the token may do with the same fields:
 * its scopes, and its sites, all pre-selected, or "all sites" with a warning.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import { DeleteButton, FormError, createRunner } from './account-ui';
import type { AccountSite } from './account-hosting';
import { SCOPES, answerLogin, createToken, getPendingLogin, listSites, listTokens, revokeToken, type ApiToken, type Grant, type PendingLogin } from './api-tokens';
import { ModalDialog } from './ModalDialog';
import { withSudo } from './passkeys';
import type { PlatformContext } from './platform';
import { describeAge } from './projects';

/** The grant a form's fields describe. */
function readGrant(form: HTMLFormElement): Grant {
  const data = new FormData(form);
  return {
    scopes: data.getAll('scope').map(String),
    sites: data.getAll('site').map(String),
    allSites: data.get('all-sites') === 'on',
  };
}

/** Why a grant cannot be sent, or null. */
function grantProblem(grant: Grant): string | null {
  if (grant.scopes.length === 0) return 'Choose at least one thing the token may do.';
  if (!grant.allSites && grant.sites.length === 0) return 'Choose the sites the token may use, or all sites.';
  return null;
}

/** The scope and site fields: every site checked to start with, and "all sites" apart, with its warning. */
function GrantFields(props: { sites: AccountSite[]; scopes?: readonly string[] }): JSX.Element {
  const [all, setAll] = createSignal(false);
  return (
    <>
      <fieldset class="token-fieldset">
        <legend>It may</legend>
        <For each={SCOPES}>
          {(scope) => (
            <label class="checkbox">
              <input type="checkbox" name="scope" value={scope.id} checked={(props.scopes ?? ['deploy']).includes(scope.id)} />
              {scope.label}
            </label>
          )}
        </For>
      </fieldset>
      <fieldset class="token-fieldset">
        <legend>On the sites</legend>
        <For each={props.sites} fallback={<p class="account-note">You have no sites yet.</p>}>
          {(site) => (
            <label class="checkbox">
              <input type="checkbox" name="site" value={site.name} checked disabled={all()} />
              {site.name} <small>({site.role})</small>
            </label>
          )}
        </For>
        <label class="checkbox">
          <input type="checkbox" name="all-sites" onChange={(event) => setAll(event.currentTarget.checked)} />
          All sites, including ones you join later
        </label>
        <Show when={all()}>
          <p class="import-warning account-warning-note" role="status">
            A token for all sites reaches every site you are a member of now or later. Prefer naming the sites it needs.
          </p>
        </Show>
      </fieldset>
    </>
  );
}

/** A list read from the server and kept in a signal, with a way to read it again. */
function createLoaded<T>(read: () => Promise<T[]>, failed: (error: unknown) => void) {
  const [items, setItems] = createSignal<T[]>([]);
  const refetch = () => read().then(setItems, failed);
  void refetch();
  return [items, refetch] as const;
}

const age = (iso: string | null) => (iso ? describeAge(Date.parse(iso)) : 'never');

/** The account dialog's API tokens section. */
export function ApiTokensSection(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const api = platform.api;
  const runner = createRunner();
  const failed = (cause: unknown) => runner.setError(describeError(cause));
  const [tokens, refetch] = createLoaded(() => listTokens(api), failed);
  const [sites] = createLoaded(() => listSites(api), failed);
  const [making, setMaking] = createSignal(false);
  /** A token just made: its secret, shown this once. */
  const [made, setMade] = createSignal<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = createSignal(false);

  function make(event: SubmitEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const grant = readGrant(form);
    const name = String(new FormData(form).get('token-name') ?? '').trim();
    const problem = grantProblem(grant);
    if (problem) {
      runner.setError(problem);
      return;
    }
    const days = Number(new FormData(form).get('token-days'));
    void runner.run(async () => {
      const created = await withSudo(api, () => createToken(api, name, grant, days), platform.account.apply);
      setMade({ name: created.apiToken.name, token: created.token });
      setCopied(false);
      setMaking(false);
      await refetch();
    });
  }

  const revoke = (token: ApiToken) => runner.run(async () => {
    await revokeToken(api, token.id);
    await refetch();
  }).then((ok) => { if (ok) platform.announce(`Token "${token.name}" revoked.`); });

  return (
    <section aria-labelledby="tokens-heading">
      <h3 id="tokens-heading">API tokens</h3>
      <p class="account-note">For the command line (<code>pb login --with-token</code>) and automation. Each lasts until it expires or you revoke it.</p>
      <FormError error={runner.error()} />
      <Show when={made()}>
        {(shown) => (
          <div class="token-made" role="status">
            <p class="account-note">The token "{shown().name}". Copy it now: it is not shown again.</p>
            <code class="token-secret">{shown().token}</code>
            <div class="modal-actions">
              <button class="button small" onClick={() => void navigator.clipboard?.writeText(shown().token).then(() => setCopied(true), () => setCopied(false))}>
                {copied() ? 'Copied' : 'Copy token'}
              </button>
              <button class="button small primary" onClick={() => setMade(null)}>Done</button>
            </div>
          </div>
        )}
      </Show>
      <ul class="account-list">
        <For each={tokens()} fallback={<li class="account-note">No tokens.</li>}>
          {(token) => <TokenRow token={token} busy={runner.busy()} revoke={() => void revoke(token)} />}
        </For>
      </ul>
      <Show when={making()} fallback={<button class="button small" disabled={runner.busy()} onClick={() => setMaking(true)}>Make a token…</button>}>
        <form class="account-form token-form" onSubmit={make}>
          <label>Token name<input name="token-name" required maxLength={64} placeholder="CI deploys" /></label>
          <GrantFields sites={sites()} />
          <label>Expires after
            <select name="token-days">
              <option value="30">30 days</option>
              <option value="90" selected>90 days</option>
              <option value="365">a year</option>
            </select>
          </label>
          <div class="modal-actions">
            <button type="button" class="button ghost" onClick={() => setMaking(false)}>Cancel</button>
            <button type="submit" class="button primary" disabled={runner.busy()}>Make the token</button>
          </div>
        </form>
      </Show>
    </section>
  );
}

function TokenRow(props: { token: ApiToken; busy: boolean; revoke(): void }): JSX.Element {
  const [confirming, setConfirming] = createSignal(false);
  const where = () => (props.token.allSites ? 'all sites' : props.token.sites.join(', ') || 'no sites');
  return (
    <li class="account-row">
      <span>
        <strong>{props.token.name}</strong>
        <small> · {props.token.scopes.join(', ')} on {where()} · used {age(props.token.lastUsedAt)} · expires {new Date(props.token.expiresAt).toLocaleDateString()}</small>
      </span>
      <DeleteButton
        name={props.token.name}
        confirming={confirming()}
        disabled={props.busy}
        onClick={() => (confirming() ? (setConfirming(false), props.revoke()) : setConfirming(true))}
      />
    </li>
  );
}

/** The CLI approval screen: what the login is, so a phished code stands out, and what its token may do. */
export function CliLoginDialog(props: { platform: PlatformContext; code: string; onDone(): void }): JSX.Element {
  const platform = props.platform;
  const api = platform.api;
  const runner = createRunner();
  const [login, setLogin] = createSignal<PendingLogin | null>(null);
  const [sites, setSites] = createSignal<AccountSite[]>([]);
  const [missing, setMissing] = createSignal(false);
  void Promise.all([getPendingLogin(api, props.code), listSites(api)]).then(([pending, list]) => {
    setLogin(pending);
    setSites(list);
  }, () => setMissing(true));

  function approve(event: SubmitEvent) {
    event.preventDefault();
    const grant = readGrant(event.currentTarget as HTMLFormElement);
    const problem = grantProblem(grant);
    if (problem) {
      runner.setError(problem);
      return;
    }
    void runner.run(() => withSudo(api, () => answerLogin(api, login()!.userCode, grant), platform.account.apply)).then((ok) => {
      if (!ok) return;
      platform.announce('The command line is signed in. You can go back to it.');
      props.onDone();
    });
  }

  const deny = () => runner.run(() => withSudo(api, () => answerLogin(api, login()!.userCode, 'deny'), platform.account.apply)).then((ok) => {
    if (!ok) return;
    platform.announce('The command line login was denied.');
    props.onDone();
  });

  return (
    <ModalDialog title="Sign in the command line?" onClose={() => props.onDone()} class="cli-login-dialog">
      <Show when={!missing()} fallback={
        <>
          <p class="account-note" role="alert">This login has expired, was already answered, or never existed. Run <code>pb login</code> again.</p>
          <div class="modal-actions"><button class="button primary" onClick={() => props.onDone()}>Close</button></div>
        </>
      }>
        <Show when={login()} fallback={<p class="account-note">Loading the login…</p>}>
          {(pending) => (
            <form class="account-form" onSubmit={approve}>
              <p class="account-note">
                <strong>{pending().name}</strong> asked to sign in as you {describeAge(Date.parse(pending().createdAt))}, from{' '}
                {pending().ipPrefix}. Check that your terminal shows the code <strong class="cli-code">{pending().userCode}</strong>; if
                you did not just run <code>pb login</code>, deny it.
              </p>
              <GrantFields sites={sites()} scopes={['deploy']} />
              <FormError error={runner.error()} />
              <div class="modal-actions">
                <button type="button" class="button ghost" disabled={runner.busy()} onClick={() => void deny()}>Deny</button>
                <button type="submit" class="button primary" disabled={runner.busy()}>Approve</button>
              </div>
            </form>
          )}
        </Show>
      </Show>
    </ModalDialog>
  );
}
