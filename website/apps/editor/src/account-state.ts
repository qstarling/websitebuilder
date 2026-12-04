/**
 * Who is signed in to the account server, as GET /session says: nobody (and whether new accounts are taken), a
 * full session, or a recovery session, which can only add a passkey, manage passkeys and recovery codes, or sign
 * out. `unavailable` is a server that cannot be reached or is not pb-api: the account UI hides, and the editor
 * is local-only as if there were no server.
 */

import { createSignal } from 'solid-js';
import { isApiError, type ApiClient } from './api/client';

export type SignupMode = 'open' | 'invite' | 'closed';

export interface User {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export interface Session {
  user: User;
  csrfToken: string;
  recovery: boolean;
  authenticatedAt: string;
}

export type AccountState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signedOut'; signupMode: SignupMode }
  | { kind: 'signedIn'; session: Session }
  | { kind: 'recovery'; session: Session };

/** GET /session's answer: a session, or no user with the server's sign-up mode. */
type SessionAnswer = Session | { user: null; signupMode: SignupMode };

/** The state a session (or none) puts the account in. */
export function stateOf(answer: SessionAnswer): AccountState {
  if (answer.user === null) return { kind: 'signedOut', signupMode: answer.signupMode };
  return answer.recovery ? { kind: 'recovery', session: answer } : { kind: 'signedIn', session: answer };
}

export type AccountStore = ReturnType<typeof createAccountState>;

export function createAccountState(api: ApiClient) {
  const [state, setState] = createSignal<AccountState>({ kind: 'loading' });
  /** The sign-up mode last seen, kept for the sign-in form after signing out. */
  let signupMode: SignupMode = 'open';

  /** Shows `answer` as the account's state, keeping its CSRF token for the client. */
  function apply(answer: SessionAnswer) {
    const next = stateOf(answer);
    if (next.kind === 'signedOut') signupMode = next.signupMode;
    api.setCsrfToken(answer.user === null ? null : answer.csrfToken);
    setState(next);
  }

  return {
    state,
    apply,
    /**
     * Reads the session again. A server that cannot be reached, is not pb-api or is failing reads as unavailable:
     * the editor carries on local-only, and the next refresh (on focus, or the account button) tries again.
     */
    async refresh(): Promise<void> {
      try {
        const answer = (await api.get<SessionAnswer>('/session')).data;
        if (answer) apply(answer);
        else setState({ kind: 'unavailable' });
      } catch (error) {
        setState(isApiError(error, 'unauthenticated') ? { kind: 'signedOut', signupMode } : { kind: 'unavailable' });
      }
    },
    /** The session ended (signed out here, elsewhere, or expired). */
    signedOut() {
      api.setCsrfToken(null);
      setState({ kind: 'signedOut', signupMode });
    },
    /** The signed-in user, in a full or a recovery session. */
    user(): User | null {
      const current = state();
      return current.kind === 'signedIn' || current.kind === 'recovery' ? current.session.user : null;
    },
  };
}
