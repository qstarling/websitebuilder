import { describe, expect, it } from 'vitest';
import { createApiClient } from './client';
import { getSite, leaveSite, putMember, removeMember, type SiteDetail } from './site-members';

const detail: SiteDetail = { id: 'site_1', name: 'my blog', role: 'owner', createdAt: '', members: [{ username: 'avery', role: 'owner' }] };

/** A client whose every request is answered with `status` and `body`, and recorded. */
function client(status: number, body: unknown) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const api = createApiClient({
    base: '/api/v1',
    fetch: async (input, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    },
  });
  api.setCsrfToken('csrf');
  return { api, calls };
}

describe('site members', () => {
  it('reads a site with its members and the account’s role', async () => {
    const { api, calls } = client(200, detail);
    expect(await getSite(api, 'my blog')).toEqual(detail);
    expect(calls).toEqual([{ method: 'GET', url: '/api/v1/sites/my%20blog', body: undefined }]);
  });

  it('puts and removes a member by name, and leaves, with the names encoded in the path', async () => {
    const put = client(200, { username: 'bo b', role: 'editor' });
    expect(await putMember(put.api, 'blog', 'bo b', 'editor')).toEqual({ username: 'bo b', role: 'editor' });
    expect(put.calls[0]).toEqual({ method: 'PUT', url: '/api/v1/sites/blog/members/bo%20b', body: { role: 'editor' } });
    const removed = client(204, null);
    await removeMember(removed.api, 'blog', 'bo/b');
    expect(removed.calls[0]).toMatchObject({ method: 'DELETE', url: '/api/v1/sites/blog/members/bo%2Fb' });
    const left = client(204, null);
    await leaveSite(left.api, 'my blog');
    expect(left.calls[0]).toEqual({ method: 'POST', url: '/api/v1/sites/my%20blog/leave', body: {} });
  });
});
