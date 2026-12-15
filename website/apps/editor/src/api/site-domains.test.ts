import { describe, expect, it } from 'vitest';
import { createApiClient } from './client';
import { addDomain, listDomains, removeDomain, verifyDomain, type DomainView } from './site-domains';

const pending = { domain: 'www.example.org', status: 'pending' } as DomainView;

/** A client whose every request is answered with `status` and `body`, and recorded. */
function client(status: number, body: unknown) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const api = createApiClient({
    base: '/api/v1',
    fetch: async (input, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      const json = { 'Content-Type': 'application/json' };
      return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: json });
    },
  });
  api.setCsrfToken('csrf');
  return { api, calls };
}

describe('site domains', () => {
  it('lists a site’s domains', async () => {
    const { api, calls } = client(200, { items: [pending] });
    expect(await listDomains(api, 'my blog')).toEqual([pending]);
    expect(calls).toEqual([{ method: 'GET', url: '/api/v1/sites/my%20blog/domains', body: undefined }]);
  });

  it('adds, checks and removes one, by its name in the path', async () => {
    const added = client(201, pending);
    expect(await addDomain(added.api, 'blog', 'www.example.org')).toEqual(pending);
    expect(added.calls[0]).toEqual({ method: 'POST', url: '/api/v1/sites/blog/domains', body: { domain: 'www.example.org' } });
    const checked = client(200, pending);
    expect(await verifyDomain(checked.api, 'blog', 'www.example.org')).toEqual(pending);
    expect(checked.calls[0]).toMatchObject({ method: 'POST', url: '/api/v1/sites/blog/domains/www.example.org/verify' });
    const removed = client(204, null);
    await removeDomain(removed.api, 'blog', 'www.example.org');
    expect(removed.calls[0]).toMatchObject({ method: 'DELETE', url: '/api/v1/sites/blog/domains/www.example.org' });
  });
});
