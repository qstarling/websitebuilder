import { createEmptyDocument } from '@portfolio-blog/document';
import { describe, expect, it } from 'vitest';
import { ApiError, CSRF_HEADER, createApiClient, describeError, isApiError } from './client';
import { apiPath } from './endpoint';
import { createRemoteProjects } from './remote-projects';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 || status === 304 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-ID': 'req-1', ...headers },
  });
}

/** A fetch that answers from `answers` in turn and records each call. */
function fakeFetch(answers: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      credentials: init?.credentials,
    });
    const next = answers.shift();
    if (!next) throw new Error('no answer queued');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

describe('the API client', () => {
  it('reads the CSRF token from the session once, and sends it on unsafe requests only', async () => {
    const { fetch, calls } = fakeFetch([
      json(200, { user: { id: 'usr_a' }, csrfToken: 'tok-1' }),
      json(201, { ok: true }),
      json(200, { items: [] }),
      json(204, null),
    ]);
    const api = createApiClient({ base: '/api/v1', fetch });
    await api.request('POST', '/projects', { body: { name: 'A' } });
    await api.get('/projects');
    await api.request('DELETE', '/projects/prj_1');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET /api/v1/session', 'POST /api/v1/projects', 'GET /api/v1/projects', 'DELETE /api/v1/projects/prj_1',
    ]);
    expect(calls[1]!.headers[CSRF_HEADER]).toBe('tok-1');
    expect(calls[1]!.headers['Content-Type']).toBe('application/json');
    expect(calls[1]!.body).toEqual({ name: 'A' });
    expect(calls[2]!.headers[CSRF_HEADER]).toBeUndefined();
    expect(calls[3]!.headers[CSRF_HEADER]).toBe('tok-1');
    expect(calls.every((call) => call.credentials === 'same-origin')).toBe(true);
  });

  it('fetches a new token once when the server says the one sent is stale', async () => {
    const { fetch, calls } = fakeFetch([
      json(403, { error: { code: 'csrf-failed', message: 'stale' } }),
      json(200, { user: { id: 'usr_a' }, csrfToken: 'tok-2' }),
      json(200, { ok: true }),
    ]);
    const api = createApiClient({ base: '/api/v1', fetch });
    api.setCsrfToken('tok-1');
    await api.request('PATCH', '/account', { body: { displayName: 'A' } });
    expect(calls.map((call) => call.headers[CSRF_HEADER])).toEqual(['tok-1', undefined, 'tok-2']);
  });

  it('gives up after one fresh token is refused too', async () => {
    const refused = () => json(403, { error: { code: 'csrf-failed', message: 'This request did not come from the editor’s origin.' } });
    const { fetch } = fakeFetch([refused(), json(200, { user: null, signupMode: 'open' }), refused()]);
    const api = createApiClient({ base: '/api/v1', fetch });
    api.setCsrfToken('tok-1');
    await expect(api.request('POST', '/auth/logout')).rejects.toMatchObject({ status: 403, code: 'csrf-failed' });
  });

  it('sends conditions and idempotency keys, and reads ETags unquoted', async () => {
    const { fetch, calls } = fakeFetch([json(201, { revision: { id: 'rev_2' } }, { ETag: '"rev_2"' }), json(304, null, { ETag: 'W/"rev_2"' })]);
    const api = createApiClient({ base: '/api/v1', fetch });
    api.setCsrfToken('tok');
    const pushed = await api.request('POST', '/x', { body: {}, ifMatch: 'rev_1', idempotencyKey: 'key-1' });
    expect(pushed.etag).toBe('rev_2');
    expect(calls[0]!.headers['If-Match']).toBe('"rev_1"');
    expect(calls[0]!.headers['Idempotency-Key']).toBe('key-1');
    const unchanged = await api.get('/doc', { ifNoneMatch: 'rev_2', text: true });
    expect(unchanged).toEqual({ status: 304, data: null, etag: 'rev_2' });
    expect(calls[1]!.headers['If-None-Match']).toBe('"rev_2"');
  });

  it('maps errors to messages that say what to do, with the request ID', async () => {
    const { fetch } = fakeFetch([
      json(412, { error: { code: 'head-moved', message: 'The configuration has changed.', head: { id: 'rev_9', createdAt: 't', author: 'bo' } } }),
      json(401, { error: { code: 'unauthenticated', message: 'Sign in first.' } }),
      new TypeError('Failed to fetch'),
      new Response('<h1>Not found</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } }),
      new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ]);
    const api = createApiClient({ base: '/api/v1', fetch });
    const caught = async (path: string) => api.get(path).then(() => null, (error: unknown) => error as ApiError);

    const moved = await caught('/a');
    expect(moved).toBeInstanceOf(ApiError);
    expect(moved?.status).toBe(412);
    expect(moved?.body?.head?.id).toBe('rev_9');
    expect(moved?.detail).toBe('The configuration has changed. (request ID req-1)');
    expect(moved?.retryable).toBe(false);

    const signedOut = await caught('/b');
    expect(signedOut?.message).toContain('Sign in again');
    expect(isApiError(signedOut, 'unauthenticated')).toBe(true);
    expect(isApiError(signedOut, 'head-moved')).toBe(false);

    const offline = await caught('/c');
    expect(offline).toMatchObject({ status: 0, code: 'network', requestId: null });
    expect(offline?.retryable).toBe(true);
    expect(describeError(offline)).toContain('saved on this device');

    expect(await caught('/d')).toMatchObject({ status: 404, code: 'unavailable' });
    expect(await caught('/e')).toMatchObject({ code: 'unavailable' });
    expect(describeError(new Error('plain'))).toBe('plain');
    expect(describeError('text')).toBe('text');
  });
});

describe('the remote projects client', () => {
  it('pushes, restores and reads documents by configuration', async () => {
    const doc = createEmptyDocument();
    const { fetch, calls } = fakeFetch([
      json(200, { csrfToken: 'tok' }),
      json(201, { revision: { id: 'rev_2' } }, { ETag: '"rev_2"' }),
      new Response(JSON.stringify(doc), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"rev_2"' } }),
      json(304, null, { ETag: '"rev_2"' }),
      json(201, { revision: { id: 'rev_3', restoredFrom: 'rev_1' } }),
      json(200, { items: [{ id: 'rev_3' }], nextCursor: 'c1' }),
    ]);
    const remote = createRemoteProjects(createApiClient({ base: '/api/v1', fetch }));
    expect((await remote.push('prj 1', 'main', doc, 'rev_1', 'k1')).id).toBe('rev_2');
    expect(calls[1]!.url).toBe('/api/v1/projects/prj%201/configurations/main/revisions');
    expect(calls[1]!.body).toEqual({ document: doc, kind: 'autosave' });
    expect(await remote.getDocument('prj_1', 'main')).toEqual({ doc, head: 'rev_2' });
    expect(await remote.getDocument('prj_1', 'main', 'rev_2')).toBeNull();
    expect((await remote.restore('prj_1', 'main', 'rev_1', 'rev_2', 'k2')).restoredFrom).toBe('rev_1');
    expect(calls[4]!.body).toEqual({ revisionId: 'rev_1' });
    expect(await remote.listRevisions('prj_1', { configuration: 'main', cursor: 'c0' })).toEqual({ items: [{ id: 'rev_3' }], nextCursor: 'c1' });
    expect(calls[5]!.url).toBe('/api/v1/projects/prj_1/revisions?limit=50&configuration=main&cursor=c0');
  });

  it('lists every page of projects, and refuses a document it cannot read', async () => {
    const { fetch } = fakeFetch([
      json(200, { items: [{ id: 'a' }], nextCursor: 'n' }),
      json(200, { items: [{ id: 'b' }] }),
      new Response('{"not":"a document"', { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"rev_1"' } }),
    ]);
    const remote = createRemoteProjects(createApiClient({ base: '/api/v1', fetch }));
    expect((await remote.listAllProjects()).map((p) => p.id)).toEqual(['a', 'b']);
    await expect(remote.getRevisionDocument('prj_1', 'rev_1')).rejects.toMatchObject({ code: 'unreadable-document' });
  });
});

describe('the account trash client', () => {
  it('deletes a project, lists every page of the deleted ones, and restores one, with the ID encoded', async () => {
    const deleted = { id: 'prj_1', name: 'A', siteId: null, deletedAt: '2026-12-01T10:00:00Z', purgeAt: null, bytesUsed: 1 };
    const { fetch, calls } = fakeFetch([
      json(200, { csrfToken: 'tok' }),
      json(204, null),
      json(200, { items: [deleted], nextCursor: 'n' }),
      json(200, { items: [{ ...deleted, id: 'prj_2' }] }),
      json(200, { id: 'prj 1', name: 'A', siteId: null, owner: true }),
    ]);
    const remote = createRemoteProjects(createApiClient({ base: '/api/v1', fetch }));
    await remote.deleteProject('prj 1');
    expect((await remote.listDeleted()).map((p) => p.id)).toEqual(['prj_1', 'prj_2']);
    expect((await remote.restoreProject('prj 1')).siteId).toBeNull();
    expect(calls.slice(1).map((call) => `${call.method} ${call.url}`)).toEqual([
      'DELETE /api/v1/projects/prj%201',
      'GET /api/v1/projects/deleted?limit=200',
      'GET /api/v1/projects/deleted?limit=200&cursor=n',
      'POST /api/v1/projects/prj%201/restore',
    ]);
  });
});

describe('apiPath', () => {
  const page = (content: string | null) => ({
    querySelector: () => (content === null ? null : { getAttribute: () => content }),
  }) as unknown as Pick<Document, 'querySelector'>;

  it('reads a same-origin path from the meta', () => {
    expect(apiPath(page('/api/v1'))).toBe('/api/v1');
    expect(apiPath(page(' /api/v1/ '))).toBe('/api/v1');
  });

  it('ignores no meta, and any address off the editor’s own origin', () => {
    for (const content of [null, '', '/', 'api/v1', '//evil.example/api', 'https://evil.example/api', '/\\evil.example', 'javascript:alert(1)']) {
      expect(apiPath(page(content))).toBeNull();
    }
  });
});
