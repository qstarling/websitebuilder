/**
 * The CLI's client for pb-api (website/services/platform): the device login, who a token acts for, revoking it, and
 * the short-lived deploy tokens pb-host takes. Every request carries the API token as a bearer, never in a URL.
 */

import { trimTrailingSlashes } from '@portfolio-blog/document';
import { DeployError } from '@portfolio-blog/publisher';

export type PlatformFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

/** What deploy, deploys and promote may do with a deploy token. */
export type DeployAccess = 'read' | 'deploy' | 'production';

/** A failure from pb-api, with a message to show. */
export class PlatformError extends DeployError {
  constructor(message: string, status?: number, code?: string) {
    super(message, status, code);
    this.name = 'PlatformError';
  }
}

export interface DeviceLogin {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresIn: number;
}

export interface WhoAmI {
  user: { username: string; displayName: string };
  token: { id: string; name: string; scopes: string[]; sites: string[]; allSites: boolean; expiresAt: string };
}

export interface IssuedDeployToken {
  token: string;
  expiresAt: string;
  hostUrl: string;
}

/** pb-api's address as given (`https://builder.example.com`), without a trailing slash; null when it is not one. */
export function normalizeApiUrl(value: string): string | null {
  const trimmed = trimTrailingSlashes(value.trim()).replace(/\/api\/v1$/, '');
  return /^https?:\/\/[^\s/?#@]+$/i.test(trimmed) ? trimmed : null;
}

/** Whether a URL is plain http to another machine than this one (localhost, *.localhost, 127.0.0.0/8 or ::1). */
export function isPlainHttpElsewhere(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  return parsed.protocol === 'http:' && !loopback;
}

/** `url`, unless it is plain http to another machine: the tokens sent to it could be read on the way. */
export function requireSecureUrl(url: string, what: string): string {
  if (isPlainHttpElsewhere(url)) {
    throw new PlatformError(`${what} at ${url} must be https:// (http:// is allowed only for localhost), since tokens are sent to it.`);
  }
  return url;
}

/** Answers that end a poll, and what each means. */
export type PollResult =
  | { kind: 'pending' }
  | { kind: 'slow-down' }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'approved'; token: string; username: string };

const MESSAGES: Record<string, string> = {
  'invalid-token': 'Your API token is not valid any more (expired, revoked, or for another server). Run pb login again.',
  'insufficient-scope': 'Your API token does not have the scope this needs. Run pb login again and choose it.',
  'not-configured': 'The account server does not issue deploy tokens: it needs a signing key and pb-host\'s address (-host-url).',
};

/** A client for the account server at `apiUrl`, which must be https but for localhost. */
export function createPlatform(apiUrl: string, fetcher: PlatformFetch = (url, init) => fetch(url, init)) {
  const base = `${requireSecureUrl(apiUrl, 'The account server')}/api/v1`;

  async function send(method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetcher(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch {
      throw new PlatformError(`Could not reach the account server at ${apiUrl}.`);
    }
    const text = await response.text().catch(() => '');
    let data: unknown;
    try {
      data = text === '' ? null : JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: response.status, data };
  }

  /** The answer's data, or a PlatformError for a refusal. */
  async function call<T>(method: string, path: string, token: string | null, body?: unknown): Promise<T> {
    const { status, data } = await send(method, path, token, body);
    if (status >= 200 && status < 300) return data as T;
    throw refusal(status, data);
  }

  function refusal(status: number, data: unknown): PlatformError {
    const error = (data as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof error?.code === 'string' ? error.code : undefined;
    const message = (code !== undefined ? MESSAGES[code] : undefined) ?? (typeof error?.message === 'string' ? error.message : `The account server answered ${status}.`);
    return new PlatformError(message, status, code);
  }

  return {
    startLogin: (name: string) => call<DeviceLogin>('POST', '/cli/login', null, { name }),

    /** One poll of a device login. */
    async poll(deviceCode: string): Promise<PollResult> {
      const { status, data } = await send('POST', '/cli/login/poll', null, { deviceCode });
      const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
      if (status === 200) {
        const answer = data as { token?: unknown; user?: { username?: unknown } };
        if (typeof answer.token !== 'string') throw new PlatformError('The account server sent back something that is not a token.');
        return { kind: 'approved', token: answer.token, username: String(answer.user?.username ?? '') };
      }
      if (status === 428 || code === 'authorization-pending') return { kind: 'pending' };
      if (code === 'slow-down') return { kind: 'slow-down' };
      if (status === 403) return { kind: 'denied' };
      if (status === 410) return { kind: 'expired' };
      throw refusal(status, data);
    },

    whoami: (token: string) => call<WhoAmI>('GET', '/session', token),

    revoke: async (token: string) => {
      await call<null>('DELETE', '/account/tokens/current', token);
    },

    /** A deploy token for one site, from pb-api. */
    async deployToken(token: string, site: string, access: DeployAccess): Promise<IssuedDeployToken> {
      const issued = await call<Partial<IssuedDeployToken>>('POST', `/sites/${encodeURIComponent(site)}/deploy-tokens`, token, { access });
      if (typeof issued.token !== 'string' || typeof issued.hostUrl !== 'string') throw new PlatformError('The account server sent back something that is not a deploy token.');
      return issued as IssuedDeployToken;
    },
  };
}

export type Platform = ReturnType<typeof createPlatform>;
