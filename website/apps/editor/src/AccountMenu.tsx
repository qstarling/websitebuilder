/**
 * The account menu in the top bar: "Sign in" when signed out, which opens sign-in with a passkey, creating an
 * account, or a recovery code; when signed in, who you are, the account dialog, uploading local projects, and
 * signing out. New recovery codes are shown once, in a dialog of their own.
 */

import { For, Show, createSignal, onCleanup, type JSX } from 'solid-js';
import { describeError } from './api/client';
import type { Session } from './account-state';
import { AccountDialog } from './AccountDialog';
import { ModalDialog } from './ModalDialog';
import { register, recover, signIn } from './passkeys';
import type { PlatformContext } from './platform';

/** Runs `task` while `setBusy` says so, putting what went wrong in `setError` (null when it worked). */
export async function attempt(setBusy: (busy: boolean) => void, setError: (error: string | null) => void, task: () => Promise<unknown>): Promise<boolean> {
  setBusy(true);
  setError(null);
  try {
    await task();
    return true;
  } catch (error) {
    setError(describeError(error));
    return false;
  } finally {
    setBusy(false);
  }
}

/**
 * Closes a top-bar menu on a press outside it, or on Escape wherever the focus is (a button pressed in the menu
 * may have gone, leaving it on the page). Returns what removes the listeners.
 */
export function closeOnOutside(menu: () => HTMLElement | undefined, open: () => boolean, close: () => void): () => void {
  const onPointer = (event: PointerEvent) => {
    const element = menu();
    if (open() && element && !element.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open()) return;
    // Before the editor's own Escape, which would also clear the selection.
    event.stopImmediatePropagation();
    close();
    menu()?.querySelector<HTMLElement>('button[aria-expanded]')?.focus();
  };
  window.addEventListener('pointerdown', onPointer);
  window.addEventListener('keydown', onKey, true);
  return () => {
    window.removeEventListener('pointerdown', onPointer);
    window.removeEventListener('keydown', onKey, true);
  };
}

/** An error message for a form, read out when it appears. */
export function FormError(props: { error: string | null }): JSX.Element {
  return <Show when={props.error}>{(message) => <p class="import-error account-error" role="alert">{message()}</p>}</Show>;
}

export function AccountMenu(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const [open, setOpen] = createSignal(false);
  let menu: HTMLDivElement | undefined;

  onCleanup(closeOnOutside(() => menu, open, () => setOpen(false)));

  /** The recovery codes dialog, while it is the one open. */
  const codesShown = () => {
    const shown = platform.dialog();
    return typeof shown === 'object' && shown !== null ? shown : null;
  };
  /** After a new account's codes: signed in, which may offer to upload this device's projects. */
  const closeCodes = (after: Session | undefined) => (after ? platform.signedIn(after) : platform.setDialog(null));

  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <>
      <Show when={platform.account.state().kind === 'signedOut'}>
        <button class="button ghost" onClick={() => platform.setDialog('signIn')}>Sign in</button>
      </Show>
      <Show when={platform.account.user()}>
          {(user) => (
            <div class="account-menu" ref={menu}>
              <Show when={platform.account.state().kind === 'recovery'}>
                <button class="button small account-warning" onClick={() => platform.setDialog('account')}>Add a passkey</button>
              </Show>
              <button
                class="button ghost account-button"
                aria-expanded={open()}
                aria-controls="account-menu-list"
                aria-label={`Account: ${user().displayName}`}
                onClick={() => setOpen(!open())}
              >{user().displayName}</button>
              <Show when={open()}>
                <div class="account-menu-list" id="account-menu-list">
                  <p class="account-who">Signed in as <strong>{user().displayName}</strong> (@{user().username})</p>
                  <button class="button small ghost" onClick={choose(() => platform.setDialog('account'))}>Passkeys and sessions…</button>
                  <Show when={platform.account.state().kind === 'signedIn' && platform.unlinked().length > 0}>
                    <button class="button small ghost" onClick={choose(() => platform.setDialog('upload'))}>Upload projects from this device…</button>
                  </Show>
                  <button class="button small ghost" onClick={choose(() => void platform.signOut())}>Sign out</button>
                </div>
              </Show>
            </div>
          )}
      </Show>
      <Show when={platform.dialog() === 'signIn'}>
        <SignInDialog platform={platform} />
      </Show>
      <Show when={platform.dialog() === 'account'}>
        <AccountDialog platform={platform} />
      </Show>
      <Show when={codesShown()}>
        {(shown) => <RecoveryCodesDialog codes={shown().recoveryCodes} onClose={() => closeCodes(shown().after)} />}
      </Show>
    </>
  );
}

function SignInDialog(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const [mode, setMode] = createSignal<'signIn' | 'create' | 'recover'>('signIn');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const signupMode = () => {
    const state = platform.account.state();
    return state.kind === 'signedOut' ? state.signupMode : 'closed';
  };

  const usePasskey = () => attempt(setBusy, setError, async () => platform.signedIn(await signIn(platform.api)));

  function createAccount(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    void attempt(setBusy, setError, async () => {
      const { recoveryCodes, ...session } = await register(platform.api, {
        username: text('username'),
        displayName: text('displayName'),
        invite: text('invite') || undefined,
      });
      platform.account.apply(session);
      platform.setDialog({ recoveryCodes, after: session });
    });
  }

  function useCode(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    void attempt(setBusy, setError, async () => {
      platform.signedIn(await recover(platform.api, String(form.get('username') ?? '').trim(), String(form.get('code') ?? '').trim()));
    });
  }

  const switchTo = (next: 'signIn' | 'create' | 'recover') => () => {
    setError(null);
    setMode(next);
  };

  return (
    <ModalDialog title="Sign in to sync your projects" onClose={() => platform.setDialog(null)}>
      <Show when={mode() === 'signIn'}>
          <p class="account-note">Sign in to keep your projects in your account, with their history, and open them on other devices.</p>
          <button class="button primary" disabled={busy()} onClick={() => void usePasskey()}>Sign in with a passkey</button>
          <FormError error={error()} />
          <div class="account-links">
            <Show when={signupMode() !== 'closed'}>
              <button class="button small ghost" onClick={switchTo('create')}>Create an account</button>
            </Show>
            <button class="button small ghost" onClick={switchTo('recover')}>Lost your passkey? Use a recovery code</button>
          </div>
      </Show>
      <Show when={mode() === 'create'}>
          <form class="account-form" onSubmit={createAccount}>
            <label>Username<input name="username" required autocomplete="username" pattern="[a-z0-9][a-z0-9\-]{1,38}" aria-describedby="username-rule" /></label>
            <small id="username-rule">2 to 39 lowercase letters, digits and hyphens.</small>
            <label>Display name<input name="displayName" required maxLength={64} autocomplete="name" /></label>
            <Show when={signupMode() === 'invite'}>
              <label>Invite code<input name="invite" required autocomplete="off" /></label>
            </Show>
            <FormError error={error()} />
            <div class="modal-actions">
              <button type="button" class="button ghost" onClick={switchTo('signIn')}>Back</button>
              <button type="submit" class="button primary" disabled={busy()}>Create account with a passkey</button>
            </div>
          </form>
      </Show>
      <Show when={mode() === 'recover'}>
          <form class="account-form" onSubmit={useCode}>
            <p class="account-note">A recovery code signs you in for an hour, to add a new passkey. Each code works once.</p>
            <label>Username<input name="username" required autocomplete="username" /></label>
            <label>Recovery code<input name="code" required autocomplete="one-time-code" placeholder="abcd-efgh-ijkl-mnop" /></label>
            <FormError error={error()} />
            <div class="modal-actions">
              <button type="button" class="button ghost" onClick={switchTo('signIn')}>Back</button>
              <button type="submit" class="button primary" disabled={busy()}>Use recovery code</button>
            </div>
          </form>
      </Show>
    </ModalDialog>
  );
}

/** New recovery codes, shown this once: the server keeps only their hashes. */
export function RecoveryCodesDialog(props: { codes: string[]; onClose(): void }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  /** Set when Escape or × asked to close: the codes are gone once it does, so that is confirmed first. */
  const [leaving, setLeaving] = createSignal(false);
  const copy = () => navigator.clipboard?.writeText(props.codes.join('\n')).then(() => setCopied(true), () => setCopied(false));
  return (
    <ModalDialog title="Your recovery codes" onClose={() => setLeaving(true)}>
      <p class="account-note">
        If you lose your passkeys, each of these codes signs you in once, to add a new one. Keep them somewhere safe:
        they are shown only now.
      </p>
      <ol class="recovery-codes" aria-label="Recovery codes">
        <For each={props.codes}>{(code) => <li><code>{code}</code></li>}</For>
      </ol>
      <Show when={leaving()} fallback={
        <div class="modal-actions">
          <button class="button ghost" onClick={() => void copy()}>{copied() ? 'Copied' : 'Copy codes'}</button>
          <button class="button primary" onClick={() => props.onClose()}>I have saved them</button>
        </div>
      }>
        <div class="import-warning" role="alert">
          <p class="account-note">These codes are not shown again. Close without saving them?</p>
          <div class="modal-actions">
            <button class="button ghost" ref={(el) => queueMicrotask(() => el.focus())} onClick={() => setLeaving(false)}>Back to the codes</button>
            <button class="button" onClick={() => props.onClose()}>Close anyway</button>
          </div>
        </div>
      </Show>
    </ModalDialog>
  );
}
