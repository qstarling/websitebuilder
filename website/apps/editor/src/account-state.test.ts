import { describe, expect, it } from 'vitest';
import { createApiClient } from './api/client';
import { createAccountState } from './account-state';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The account state over a client whose fetch answers `answer` to GET /session. */
function stateFor(answer: () => Response) {
  return createAccountState(createApiClient({ base: '/api/v1', fetch: (async () => answer()) as typeof fetch }));
}

const session = { user: { id: 'usr_a', username: 'avery', displayName: 'Avery', isAdmin: false }, csrfToken: 't', recovery: false, authenticatedAt: '' };

describe('the account state', () => {
  it('reads who is signed in, and how', async () => {
    const full = stateFor(() => json(200, session));
    await full.refresh();
    expect(full.state().kind).toBe('signedIn');
    expect(full.user()?.username).toBe('avery');

    const recovery = stateFor(() => json(200, { ...session, recovery: true }));
    await recovery.refresh();
    expect(recovery.state().kind).toBe('recovery');

    const nobody = stateFor(() => json(200, { user: null, signupMode: 'invite' }));
    await nobody.refresh();
    expect(nobody.state()).toEqual({ kind: 'signedOut', signupMode: 'invite' });
    expect(nobody.user()).toBeNull();
  });

  it('keeps the sign-up mode for after a sign-out', async () => {
    const account = stateFor(() => json(200, { user: null, signupMode: 'closed' }));
    await account.refresh();
    account.apply(session);
    account.signedOut();
    expect(account.state()).toEqual({ kind: 'signedOut', signupMode: 'closed' });
  });

  it('is unavailable when the server cannot be reached, is not pb-api or is failing', async () => {
    for (const answer of [
      () => { throw new TypeError('Failed to fetch'); },
      () => new Response('<h1>Not found</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      () => json(500, { error: { code: 'internal', message: 'boom' } }),
    ]) {
      const account = stateFor(answer);
      await account.refresh();
      expect(account.state().kind).toBe('unavailable');
    }
  });
});
