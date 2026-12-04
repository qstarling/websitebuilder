/**
 * The editor's client for pb-api: JSON over same-origin fetches, with the session cookie and, on every unsafe
 * request, the session's CSRF token in X-PB-CSRF. pb-api's errors (`{"error": {"code", "message"}}`) become
 * ApiErrors whose message says what to do, with the request ID pb-api logged it under, so a report can be traced.
 */

export const CSRF_HEADER = 'X-PB-CSRF';
const REQUEST_ID_HEADER = 'X-Request-ID';

/** An issue pb-api found in a document it refused (422 invalid-document). */
export interface DocumentIssue {
  path: string;
  message: string;
}

/** The configuration's head when a push was refused because it moved (412 head-moved). */
export interface MovedHead {
  id: string;
  createdAt: string;
  author: string;
}

interface ErrorBody {
  code: string;
  message: string;
  issues?: DocumentIssue[];
  head?: MovedHead;
}

/**
 * Messages for codes whose server wording does not say what to do in the editor. The rest are pb-api's own,
 * which are written for people.
 */
const MESSAGES: Record<string, string> = {
  network: 'The account server could not be reached. Your work is saved on this device; it syncs once you are back online.',
  unavailable: 'This editor is not connected to an account server.',
  unauthenticated: 'You are signed out. Sign in again to sync your projects.',
  'rate-limited': 'Too many requests for now. Wait a minute, then try again.',
  internal: 'The account server ran into a problem. Try again in a moment.',
  busy: 'The account server is busy. Try again in a moment.',
};

export class ApiError extends Error {
  constructor(
    /** The HTTP status, or 0 when no answer came. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | null,
    readonly body: ErrorBody | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** The message to show, with the request ID when there is one. */
  get detail(): string {
    return this.requestId ? `${this.message} (request ID ${this.requestId})` : this.message;
  }

  /** Whether trying again later may work: no answer, the server's fault, or a limit that resets. */
  get retryable(): boolean {
    return this.status === 0 || this.status >= 500 || this.status === 429;
  }
}

/** Whether `error` is an ApiError with `code`. */
export function isApiError(error: unknown, code?: string): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}

/** What any error says to a person: an ApiError's detail, or the error's own message. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.detail;
  return error instanceof Error ? error.message : String(error);
}

export interface RequestOptions {
  body?: unknown;
  /** The revision a change is based on; sent quoted, as pb-api's ETags are. */
  ifMatch?: string;
  ifNoneMatch?: string;
  idempotencyKey?: string;
  /** Read the answer as text (a document, kept exactly as stored) rather than JSON. */
  text?: boolean;
}

export interface ApiResponse<T> {
  status: number;
  /** The answer; null for 204 and 304. */
  data: T | null;
  /** The ETag's revision, unquoted, when the answer has one. */
  etag: string | null;
}

export interface ApiClientOptions {
  /** The API's same-origin path, `/api/v1`. */
  base: string;
  fetch?: typeof fetch;
}

export type ApiClient = ReturnType<typeof createApiClient>;

function plainError(code: string, status: number, requestId: string | null = null): ApiError {
  return new ApiError(status, code, MESSAGES[code] ?? code, requestId);
}

const isUnsafe = (method: string) => method !== 'GET' && method !== 'HEAD';

/** `"rev_1"` or `W/"rev_1"` → `rev_1`. */
function unquote(tag: string | null): string | null {
  return tag === null ? null : tag.replace(/^W\//, '').replace(/^"|"$/g, '');
}

export function createApiClient(options: ApiClientOptions) {
  const fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let csrfToken: string | null = null;

  /** Reads the session's CSRF token; a signed-out session has none, and needs none. */
  async function refreshCsrf(): Promise<void> {
    const session = await send<{ csrfToken?: string }>('GET', '/session', {}, false);
    csrfToken = session.data?.csrfToken ?? null;
  }

  async function failure(response: Response): Promise<ApiError> {
    const requestId = response.headers.get(REQUEST_ID_HEADER);
    let body: ErrorBody | null = null;
    if (response.headers.get('Content-Type')?.includes('application/json')) {
      body = ((await response.json().catch(() => null)) as { error?: ErrorBody } | null)?.error ?? null;
    }
    // Without pb-api's error shape the answer came from something else, such as a static server's 404 page.
    if (!body) return plainError(response.status === 404 ? 'unavailable' : 'internal', response.status, requestId);
    return new ApiError(response.status, body.code, MESSAGES[body.code] ?? body.message, requestId, body);
  }

  async function send<T>(method: string, path: string, opts: RequestOptions, retryCsrf: boolean): Promise<ApiResponse<T>> {
    if (isUnsafe(method) && csrfToken === null && retryCsrf) await refreshCsrf();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (isUnsafe(method) && csrfToken !== null) headers[CSRF_HEADER] = csrfToken;
    if (opts.ifMatch !== undefined) headers['If-Match'] = `"${opts.ifMatch}"`;
    if (opts.ifNoneMatch !== undefined) headers['If-None-Match'] = `"${opts.ifNoneMatch}"`;
    if (opts.idempotencyKey !== undefined) headers['Idempotency-Key'] = opts.idempotencyKey;
    let response: Response;
    try {
      response = await fetcher(options.base + path, {
        method,
        headers,
        credentials: 'same-origin',
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch {
      throw plainError('network', 0);
    }
    if (!response.ok && response.status !== 304) {
      const error = await failure(response);
      // The token changes at every sign-in and reauthentication; one stale token is fetched again, once.
      if (error.code === 'csrf-failed' && retryCsrf) {
        await refreshCsrf();
        return send(method, path, opts, false);
      }
      throw error;
    }
    const etag = unquote(response.headers.get('ETag'));
    if (response.status === 204 || response.status === 304) return { status: response.status, data: null, etag };
    // A page served in the API's place (a single-page app's fallback) is not an answer from pb-api.
    if (!response.headers.get('Content-Type')?.includes('application/json')) throw plainError('unavailable', response.status);
    const data = (opts.text ? await response.text() : await response.json()) as T;
    return { status: response.status, data, etag };
  }

  return {
    request: <T>(method: string, path: string, opts: RequestOptions = {}) => send<T>(method, path, opts, true),
    get: <T>(path: string, opts?: RequestOptions) => send<T>('GET', path, opts ?? {}, true),
    /** Remembers the token a sign-in answered with, saving a round trip before the next change. */
    setCsrfToken(token: string | null) {
      csrfToken = token;
    },
  };
}
