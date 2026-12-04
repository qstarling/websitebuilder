/**
 * The account dialog: passkeys (add, rename, delete; the last one cannot go), new recovery codes, and the
 * account's sessions (sign out one, or all others). Adding or deleting a passkey and new codes need a passkey
 * check within the last 15 minutes, which is asked for when the server wants one. A recovery session sees only
 * what it may use, and is asked to add a passkey.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import { attempt, FormError } from './AccountMenu';
import { ModalDialog } from './ModalDialog';
import { addPasskey, deletePasskey, listPasskeys, newRecoveryCodes, renamePasskey, withSudo, type Passkey } from './passkeys';
import type { PlatformContext } from './platform';
import { describeAge } from './projects';

interface SessionRow {
  id: string;
  current: boolean;
  recovery: boolean;
  lastSeenAt: string;
  userAgent: string;
  ipPrefix: string;
}

const age = (iso: string | null) => (iso ? describeAge(Date.parse(iso)) : 'never');

/**
 * A list read from the server, and a way to read it again. A signal rather than Solid's createResource, which the
 * editor's first chunk would then have to carry (see ModalDialog's counter).
 */
export function createList<T>(read: () => Promise<T[]>, failed: (error: unknown) => void) {
  const [items, setItems] = createSignal<T[]>([]);
  const refetch = () => read().then(setItems, failed);
  void refetch();
  return [items, refetch] as const;
}

export function AccountDialog(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const api = platform.api;
  const recovery = () => platform.account.state().kind === 'recovery';
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const failed = (cause: unknown) => setError(describeError(cause));
  const [passkeys, refetchPasskeys] = createList(() => listPasskeys(api), failed);
  // A recovery session may not list sessions.
  const [sessions, refetchSessions] = createList(
    async () => (recovery() ? [] : (await api.get<{ items: SessionRow[] }>('/account/sessions')).data?.items ?? []),
    failed,
  );
  const sudo = <T,>(action: () => Promise<T>) => withSudo(api, action, platform.account.apply);
  const run = (task: () => Promise<unknown>, done?: string) =>
    attempt(setBusy, setError, task).then((ok) => { if (ok && done) platform.announce(done); });

  function add(event: SubmitEvent) {
    event.preventDefault();
    const input = (event.currentTarget as HTMLFormElement).elements.namedItem('passkey-name') as HTMLInputElement;
    void run(async () => {
      await sudo(() => addPasskey(api, input.value));
      input.value = '';
      await refetchPasskeys();
    }, 'Passkey added.');
  }

  return (
    <ModalDialog title="Your account" onClose={() => platform.setDialog(null)} class="account-dialog">
      <Show when={recovery()}>
        <p class="import-warning account-warning-note" role="status">
          You signed in with a recovery code. Add a passkey now: this session ends within the hour and can do nothing
          else.
        </p>
      </Show>
      <FormError error={error()} />

      <section aria-labelledby="passkeys-heading">
        <h3 id="passkeys-heading">Passkeys</h3>
        <ul class="account-list">
          <For each={passkeys() ?? []}>
            {(passkey) => (
              <PasskeyRow passkey={passkey} busy={busy()} run={run} platform={platform} refetch={() => void refetchPasskeys()} sudo={sudo} canRename={!recovery()} />
            )}
          </For>
        </ul>
        <form class="account-inline-form" onSubmit={add}>
          <label>New passkey’s name<input name="passkey-name" maxLength={64} placeholder="This laptop" /></label>
          <button type="submit" class="button small primary" disabled={busy()}>Add a passkey</button>
        </form>
      </section>

      <section aria-labelledby="codes-heading">
        <h3 id="codes-heading">Recovery codes</h3>
        <p class="account-note">New codes replace the ones you have, which stop working.</p>
        <button
          class="button small"
          disabled={busy()}
          onClick={() => void run(async () => platform.setDialog({ recoveryCodes: await sudo(() => newRecoveryCodes(api)) }))}
        >Make new recovery codes</button>
      </section>

      <Show when={!recovery()}>
        <section aria-labelledby="sessions-heading">
          <h3 id="sessions-heading">Signed-in sessions</h3>
          <ul class="account-list">
            <For each={sessions() ?? []}>
              {(session) => (
                <li class="account-row">
                  <span>
                    <strong>{session.current ? 'This browser' : session.userAgent || 'Unknown browser'}</strong>
                    <small> · {session.ipPrefix} · active {age(session.lastSeenAt)}</small>
                  </span>
                  <Show when={!session.current}>
                    <button
                      class="button small ghost"
                      aria-label={`Sign out ${session.userAgent || 'unknown browser'}`}
                      disabled={busy()}
                      onClick={() => void run(async () => {
                        await api.request('DELETE', `/account/sessions/${encodeURIComponent(session.id)}`);
                        await refetchSessions();
                      }, 'That session is signed out.')}
                    >Sign out</button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <button
            class="button small"
            disabled={busy() || sessions().length < 2}
            onClick={() => void run(async () => {
              await api.request('DELETE', '/account/sessions?others=1');
              await refetchSessions();
            }, 'Every other session is signed out.')}
          >Sign out all other sessions</button>
        </section>
      </Show>
    </ModalDialog>
  );
}

function PasskeyRow(props: {
  passkey: Passkey;
  busy: boolean;
  run(task: () => Promise<unknown>, done?: string): Promise<void>;
  platform: PlatformContext;
  refetch(): void;
  sudo<T>(action: () => Promise<T>): Promise<T>;
  /** A recovery session may add and delete passkeys, but not rename them. */
  canRename: boolean;
}): JSX.Element {
  const [renaming, setRenaming] = createSignal(false);
  const api = props.platform.api;

  function rename(event: SubmitEvent) {
    event.preventDefault();
    const input = (event.currentTarget as HTMLFormElement).elements.namedItem('name') as HTMLInputElement;
    void props.run(async () => {
      await renamePasskey(api, props.passkey.id, input.value.trim());
      setRenaming(false);
      props.refetch();
    });
  }

  return (
    <li class="account-row">
      <Show when={renaming()} fallback={
        <span>
          <strong>{props.passkey.name}</strong>
          <small> · added {age(props.passkey.createdAt)} · last used {age(props.passkey.lastUsedAt)}{props.passkey.backupEligible ? ' · synced' : ''}</small>
        </span>
      }>
        <form class="account-inline-form" onSubmit={rename}>
          <label class="visually-hidden" for={`rename-${props.passkey.id}`}>Passkey name</label>
          <input id={`rename-${props.passkey.id}`} name="name" value={props.passkey.name} maxLength={64} required ref={(el) => queueMicrotask(() => el.select())} />
          <button type="submit" class="button small" disabled={props.busy}>Save</button>
          <button type="button" class="button small ghost" onClick={() => setRenaming(false)}>Cancel</button>
        </form>
      </Show>
      <Show when={!renaming()}>
        <span class="account-row-buttons">
          <Show when={props.canRename}>
            <button class="button small ghost" aria-label={`Rename ${props.passkey.name}`} onClick={() => setRenaming(true)}>Rename</button>
          </Show>
          <button
            class="button small ghost danger-text"
            aria-label={`Delete ${props.passkey.name}`}
            disabled={props.busy}
            onClick={() => void props.run(async () => {
              await props.sudo(() => deletePasskey(api, props.passkey.id));
              props.refetch();
            }, 'Passkey deleted.')}
          >Delete</button>
        </span>
      </Show>
    </li>
  );
}
