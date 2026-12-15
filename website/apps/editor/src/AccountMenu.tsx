/**
 * The account menu in the top bar: "Sign in" when signed out, which opens sign-in with a passkey, creating an
 * account, or a recovery code; when signed in, who you are, the account dialog, uploading local projects, and
 * signing out. New recovery codes are shown once, in a dialog of their own.
 */

import { For, Show, createSignal, onCleanup, type JSX } from 'solid-js';
import type { Session } from './account-state';
import { FormError, closeOnOutside, createRunner, readForm } from './account-ui';
import { AccountDialog } from './AccountDialog';
import { CliLoginDialog } from './ApiTokens';
import { ModalDialog } from './ModalDialog';
import { register, recover, signIn } from './passkeys';
import type { PlatformContext } from './platform';

export function AccountMenu(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const [open, setOpen] = createSignal(false);
  let menu: HTMLDivElement | undefined;

  onCleanup(closeOnOutside(() => menu, open, () => setOpen(false)));

  /** The recovery codes dialog, while it is the one open. */
  const codesShown = () => {
    const shown = platform.dialog();
    return typeof shown === 'object' && shown !== null && 'recoveryCodes' in shown ? shown : null;
  };
  /** The code of the `pb login` being approved, while that dialog is open. */
  const cliLogin = () => {
    const shown = platform.dialog();
    return typeof shown === 'object' && shown !== null && 'cliLogin' in shown ? shown.cliLogin : null;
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
                <button class="button small ghost" onClick={choose(() => platform.setDialog('account'))}>Account…</button>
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
        <AccountDialog platform={platform} returnFocus={() => menu?.querySelector<HTMLElement>('.account-button') ?? undefined} />
      </Show>
      <Show when={cliLogin()} keyed>
        {(code) => <CliLoginDialog platform={platform} code={code} onDone={platform.cliLoginDone} />}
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
  const { busy, error, setError, run } = createRunner();
  const signupMode = () => {
    const state = platform.account.state();
    return state.kind === 'signedOut' ? state.signupMode : 'closed';
  };

  const usePasskey = () => run(async () => platform.signedIn(await signIn(platform.api)));

  function createAccount(event: SubmitEvent) {
    const text = readForm(event);
    void run(async () => {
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
    const text = readForm(event);
    void run(async () => platform.signedIn(await recover(platform.api, text('username'), text('code'))));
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
function RecoveryCodesDialog(props: { codes: string[]; onClose(): void }): JSX.Element {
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
