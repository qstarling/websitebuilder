/**
 * Passkey ceremonies with pb-api, through @simplewebauthn/browser (fetched the first time one starts, so it is in
 * no chunk the editor loads otherwise). Each ceremony's begin answers `{ceremonyId, options}`; the browser makes
 * or uses a passkey from `options`, and the finish gets `{ceremonyId, credential}`.
 */

import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { isApiError, type ApiClient } from './api/client';
import type { Session } from './account-state';

interface Ceremony<Options> {
  ceremonyId: string;
  options: { publicKey: Options };
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  backupEligible: boolean;
  backupState: boolean;
  transports: string[];
}

/** Why the browser's passkey prompt failed, for people. */
export class PasskeyError extends Error {}

const webauthn = () => import('@simplewebauthn/browser');

/** Runs the browser's side of a ceremony, turning its errors into a PasskeyError that says what happened. */
async function prompt<T>(run: () => Promise<T>): Promise<T> {
  const { browserSupportsWebAuthn } = await webauthn();
  if (!browserSupportsWebAuthn()) throw new PasskeyError('This browser cannot use passkeys.');
  try {
    return await run();
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyError('The passkey prompt was closed or timed out. Try again when you are ready.');
    if (name === 'InvalidStateError') throw new PasskeyError('This device already has a passkey for this account.');
    throw new PasskeyError(`The passkey could not be used: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Makes a new passkey from a registration begin at `beginPath`, and sends it to `finishPath`. */
async function create<T>(api: ApiClient, beginPath: string, finishPath: string, body: object, name: string | undefined): Promise<T> {
  const begin = (await api.request<Ceremony<PublicKeyCredentialCreationOptionsJSON>>('POST', beginPath, { body })).data!;
  const { startRegistration } = await webauthn();
  const credential = await prompt(() => startRegistration({ optionsJSON: begin.options.publicKey }));
  return (await api.request<T>('POST', finishPath, { body: { ceremonyId: begin.ceremonyId, credential, ...(name ? { name } : {}) } })).data!;
}

/** Uses a passkey for a sign-in begin at `beginPath`, and sends the answer to `finishPath`. */
async function use(api: ApiClient, beginPath: string, finishPath: string): Promise<Session> {
  const begin = (await api.request<Ceremony<PublicKeyCredentialRequestOptionsJSON>>('POST', beginPath, { body: {} })).data!;
  const { startAuthentication } = await webauthn();
  const credential = await prompt(() => startAuthentication({ optionsJSON: begin.options.publicKey }));
  return (await api.request<Session>('POST', finishPath, { body: { ceremonyId: begin.ceremonyId, credential } })).data!;
}

export interface NewAccount {
  username: string;
  displayName: string;
  invite?: string;
}

/** Creates an account with a new passkey: a session, and the recovery codes shown this once. */
export function register(api: ApiClient, account: NewAccount): Promise<Session & { recoveryCodes: string[] }> {
  const body = { username: account.username, displayName: account.displayName, ...(account.invite ? { invite: account.invite } : {}) };
  return create(api, '/auth/register/begin', '/auth/register/finish', body, undefined);
}

/** Signs in with any passkey this device has for the server (discoverable credentials). */
export function signIn(api: ApiClient): Promise<Session> {
  return use(api, '/auth/login/begin', '/auth/login/finish');
}

/** Signs in with a recovery code: a short session that can only add a passkey or manage them. */
export async function recover(api: ApiClient, username: string, code: string): Promise<Session> {
  return (await api.request<Session>('POST', '/auth/recover', { body: { username, code } })).data!;
}

/** Confirms it is still you, for the changes that need a recent passkey check. */
export function reauthenticate(api: ApiClient): Promise<Session> {
  return use(api, '/auth/reauth/begin', '/auth/reauth/finish');
}

/**
 * Runs `action`, and when the server wants a recent passkey check first (403 reauth-required) asks for one and
 * runs it again. `reauthenticated` gets the session the check made, whose CSRF token is new.
 */
export async function withSudo<T>(api: ApiClient, action: () => Promise<T>, reauthenticated: (session: Session) => void): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!isApiError(error, 'reauth-required')) throw error;
    reauthenticated(await reauthenticate(api));
    return action();
  }
}

export async function listPasskeys(api: ApiClient): Promise<Passkey[]> {
  return (await api.get<{ items: Passkey[] }>('/account/passkeys')).data?.items ?? [];
}

export function addPasskey(api: ApiClient, name: string): Promise<Passkey> {
  return create(api, '/account/passkeys/begin', '/account/passkeys/finish', {}, name.trim() || undefined);
}

export async function renamePasskey(api: ApiClient, id: string, name: string): Promise<Passkey> {
  return (await api.request<Passkey>('PATCH', `/account/passkeys/${encodeURIComponent(id)}`, { body: { name } })).data!;
}

export async function deletePasskey(api: ApiClient, id: string): Promise<void> {
  await api.request('DELETE', `/account/passkeys/${encodeURIComponent(id)}`);
}

export async function newRecoveryCodes(api: ApiClient): Promise<string[]> {
  return (await api.request<{ recoveryCodes: string[] }>('POST', '/account/recovery-codes', { body: {} })).data?.recoveryCodes ?? [];
}
