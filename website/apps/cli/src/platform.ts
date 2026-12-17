/**
 * The CLI's client for pb-api (website/services/platform): the device login, who a token acts for, revoking it, the
 * short-lived deploy tokens pb-host takes, and a project configuration's document, read and pushed. Every request
 * carries the API token as a bearer, never in a URL.
 */

import { createHash } from 'node:crypto';
import { isRecord, trimTrailingSlashes } from '@portfolio-blog/document';
import { DeployError } from '@portfolio-blog/publisher';
import { printable } from './content/report.js';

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

/**
 * pb-api's ids, and a configuration's name (its own rule), as `.pb/state.json` and the commands accept them: each
 * is one plain path segment, never `.` or `..`, which a URL would resolve to another route.
 */
export const PROJECT_ID = /^prj_[A-Za-z0-9]{1,64}$/;
export const REVISION_ID = /^rev_[A-Za-z0-9]{1,64}$/;
export const CONFIGURATION_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface ProjectSummary {
  id: string;
  name: string;
  siteId: string | null;
}

/** Who moved a configuration's head since the revision a push was based on, and to which revision. */
export interface MovedHead {
  id: string;
  createdAt: string;
  author: string;
}

export interface IssuedDeployToken {
  token: string;
  expiresAt: string;
  hostUrl: string;
}

/** pb-api's address as given (`https://builder.example.com`), with a lowercase scheme and no trailing slash; null when it is not one. */
export function normalizeApiUrl(value: string): string | null {
  const trimmed = trimTrailingSlashes(value.trim()).replace(/\/api\/v1$/, '');
  return /^https?:\/\/[^\s/?#@]+$/i.test(trimmed) ? trimmed.replace(/^\w+/, (scheme) => scheme.toLowerCase()) : null;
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
  'head-moved': 'The configuration changed since the revision this is based on. Run pb pull, then push again.',
  'if-match-required': 'The account server needs the revision a push is based on. Run pb pull, then push again.',
  'document-too-large': 'The document is larger than the account server takes.',
  'rate-limited': 'Too many requests to the account server; try again later.',
};

/** A push refused because the configuration's head moved: `head` is where it is now. */
export class HeadMovedError extends PlatformError {
  constructor(readonly head: MovedHead) {
    super(MESSAGES['head-moved']!, 412, 'head-moved');
    this.name = 'HeadMovedError';
  }
}

/** Bytes in lowercase RFC 4648 base32 without padding, as pb-api writes its ids. */
function base32(bytes: Uint8Array): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    for (; bits >= 5; bits -= 5) out += alphabet[(value >>> (bits - 5)) & 31];
  }
  return bits > 0 ? out + alphabet[(value << (5 - bits)) & 31] : out;
}

/** What a push sends: `document` (JSON text) as the next revision of a configuration at `base`. */
export interface Push {
  base: string;
  document: string;
  message: string;
  /** The pushing folder's random id: another folder's push of the same document is another request. */
  folder: string;
}

/**
 * The Idempotency-Key of a push: the same folder pushing the same document onto the same base, with the same message,
 * gets the same key, so a retry after a lost answer is replayed rather than pushed twice.
 */
export const pushKey = ({ base, document, message, folder }: Push): string =>
  base32(createHash('sha256').update(JSON.stringify([base, folder, message, createHash('sha256').update(document).digest('hex')])).digest());

/** Drops a response's body; a failure to do so changes nothing about the error being raised. */
const discard = (response: Response): Promise<void> | undefined => response.body?.cancel().catch(() => undefined);

/** A response's body, refused once it is larger than `max` bytes, however it is sent. */
async function readBody(response: Response, max: number): Promise<Uint8Array> {
  const tooLarge = () => new PlatformError(`The account server sent a document larger than ${max / 1024 / 1024} MiB.`);
  if (Number(response.headers.get('Content-Length')) > max) {
    await discard(response);
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  const next = () => reader?.read().catch(() => {
    throw new PlatformError('The account server stopped sending the document.');
  });
  for (let chunk = await next(); chunk && !chunk.done; chunk = await next()) {
    size += chunk.value.length;
    if (size > max) {
      await reader!.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(chunk.value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '');
  try {
    return text === '' ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * A refusal from pb-api as an error with a message to show: the issues of an invalid document, a 429's wait. What
 * the server wrote is escaped, so it cannot move the cursor or recolour the terminal.
 */
function refusal(response: Response, data: unknown): PlatformError {
  const error = (data as { error?: { code?: unknown; message?: unknown; issues?: unknown; head?: Partial<MovedHead> } } | null)?.error;
  const code = typeof error?.code === 'string' ? error.code : undefined;
  const head = error?.head;
  if (code === 'head-moved' && typeof head?.id === 'string' && typeof head.author === 'string' && typeof head.createdAt === 'string') {
    return new HeadMovedError({ id: head.id, author: head.author, createdAt: head.createdAt });
  }
  let message = (code !== undefined && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ??
    (typeof error?.message === 'string' ? printable(error.message) : `The account server answered ${response.status}.`);
  const wait = response.headers.get('Retry-After');
  if (code === 'rate-limited' && wait !== null && /^\d{1,6}$/.test(wait)) message = `Too many requests to the account server; try again in ${wait} seconds.`;
  if (Array.isArray(error?.issues)) {
    const text = (value: unknown) => (typeof value === 'string' ? printable(value) : '');
    message += error.issues.filter(isRecord).slice(0, 20).map((issue) => `\n  ${text(issue.path)}: ${text(issue.message)}`).join('');
  }
  return new PlatformError(message, response.status, code);
}

/** A client for the account server at `apiUrl`, which must be https but for localhost. */
export function createPlatform(apiUrl: string, fetcher: PlatformFetch = (url, init) => fetch(url, init)) {
  const base = `${requireSecureUrl(apiUrl, 'The account server')}/api/v1`;

  async function send(method: string, path: string, token: string | null, body?: string, headers: Record<string, string> = {}): Promise<Response> {
    const all: Record<string, string> = { Accept: 'application/json', ...headers };
    if (token !== null) all.Authorization = `Bearer ${token}`;
    if (body !== undefined) all['Content-Type'] = 'application/json';
    try {
      return await fetcher(base + path, { method, headers: all, ...(body !== undefined ? { body } : {}) });
    } catch {
      throw new PlatformError(`Could not reach the account server at ${apiUrl}.`);
    }
  }

  /** The answer's data, or a PlatformError for a refusal. `body` is sent as JSON; a string is JSON already. */
  async function call<T>(method: string, path: string, token: string | null, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await send(method, path, token, typeof body === 'string' || body === undefined ? body : JSON.stringify(body), headers);
    const data = await readJson(response);
    if (response.ok) return data as T;
    throw refusal(response, data);
  }

  const configurationPath = (projectId: string, configuration: string) =>
    `/projects/${encodeURIComponent(projectId)}/configurations/${encodeURIComponent(configuration)}`;

  return {
    startLogin: (name: string) => call<DeviceLogin>('POST', '/cli/login', null, { name }),

    /** One poll of a device login. */
    async poll(deviceCode: string): Promise<PollResult> {
      const response = await send('POST', '/cli/login/poll', null, JSON.stringify({ deviceCode }));
      const { status } = response;
      const data = await readJson(response);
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
      throw refusal(response, data);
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

    /** Every project the token reaches. */
    async listProjects(token: string): Promise<ProjectSummary[]> {
      const projects: ProjectSummary[] = [];
      let cursor: string | undefined;
      do {
        const page = await call<unknown>('GET', `/projects${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, token);
        if (!isRecord(page) || !Array.isArray(page.items)) throw new PlatformError('The account server sent back something that is not a list of projects.');
        projects.push(...page.items.filter((item): item is ProjectSummary => isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string'));
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
      } while (cursor);
      return projects;
    },

    /**
     * A configuration's document as stored, with the revision it is; null when that is still `known`. A document
     * larger than `maxBytes` is refused.
     */
    async getConfigurationDocument(token: string, projectId: string, configuration: string, known: string | undefined, maxBytes: number) {
      const response = await send('GET', `${configurationPath(projectId, configuration)}/document`, token, undefined, known ? { 'If-None-Match': `"${known}"` } : {});
      if (response.status === 304 && known) return null;
      if (!response.ok) throw refusal(response, await readJson(response));
      const revision = /^"([^"]*)"$/.exec(response.headers.get('ETag') ?? '')?.[1];
      if (revision === undefined || !REVISION_ID.test(revision)) {
        await discard(response);
        throw new PlatformError('The account server sent a document without the revision it is.');
      }
      return { bytes: await readBody(response, maxBytes), revision };
    },

    /**
     * Pushes `document` (JSON text) as the configuration's next revision, of kind import, if its head is still
     * `base`; returns the new revision. A moved head is a HeadMovedError.
     */
    async pushRevision(token: string, projectId: string, configuration: string, push: Push): Promise<string> {
      const body = `{"document":${push.document},"kind":"import","message":${JSON.stringify(push.message)}}`;
      const created = await call<{ revision?: { id?: unknown } } | null>('POST', `${configurationPath(projectId, configuration)}/revisions`, token, body, {
        'If-Match': `"${push.base}"`,
        'Idempotency-Key': pushKey(push),
      });
      const id = created?.revision?.id;
      if (typeof id !== 'string' || !REVISION_ID.test(id)) throw new PlatformError('The account server sent back something that is not a revision.');
      return id;
    },
  };
}

export type Platform = ReturnType<typeof createPlatform>;
