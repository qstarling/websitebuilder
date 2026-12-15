import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDomainMap, watchDomains } from './domain-map.js';
import { tempDir } from './test/helpers.js';

const map = (...items: unknown[]) => JSON.stringify({ items });

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function dir(): Promise<string> {
  const root = await tempDir();
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('the domain map', () => {
  it('maps domains to sites, keeping pb-api\'s order', () => {
    const parsed = parseDomainMap(map({ domain: 'www.example.com', site: 'blog' }, { domain: 'example.com', site: 'blog' }, { domain: 'xn--bcher-kva.de', site: 'shop' }));
    expect([...parsed.sites]).toEqual([['www.example.com', 'blog'], ['example.com', 'blog'], ['xn--bcher-kva.de', 'shop']]);
    expect(parsed.rejected).toBe(0);
    expect(parseDomainMap(map()).sites.size).toBe(0);
  });

  it('skips and counts entries it cannot use', () => {
    const parsed = parseDomainMap(map(
      { domain: 'ok.example.com', site: 'blog' },
      { domain: 'Upper.example.com', site: 'blog' },
      { domain: 'xn--zz.com', site: 'blog' },
      { domain: 'bad.example.com', site: 'Bad Site' },
      { domain: 'ok.example.com', site: 'other' },
      'www.example.com',
      null,
    ));
    expect([...parsed.sites]).toEqual([['ok.example.com', 'blog']]);
    expect(parsed.rejected).toBe(6);
  });

  it('refuses a text that is not a map', () => {
    expect(() => parseDomainMap('nope')).toThrow('not JSON');
    expect(() => parseDomainMap('[]')).toThrow('"items"');
    expect(() => parseDomainMap('{"items":{}}')).toThrow('"items"');
  });

  it('is read from a file, which must be readable at the start', async () => {
    const path = join(await dir(), 'domains.json');
    await writeFile(path, map({ domain: 'www.example.com', site: 'blog' }));
    const domains = await watchDomains(path, { cachePath: join(await dir(), 'cache.json') });
    cleanup.push(() => domains.close());
    expect(domains.current().sites.get('www.example.com')).toBe('blog');
    await expect(watchDomains('/nonexistent/domains.json', { cachePath: path })).rejects.toThrow('Cannot use the domain map /nonexistent/domains.json');
  });

  it('is fetched from a URL, and starts empty when it cannot be', async () => {
    const root = await dir();
    const fetchImpl = (async () => new Response(map({ domain: 'www.example.com', site: 'blog' }))) as unknown as typeof fetch;
    const domains = await watchDomains('http://pb-api:8080/api/v1/host/domains', { cachePath: join(root, 'cache.json'), fetchImpl });
    cleanup.push(() => domains.close());
    expect(domains.current().sites.get('www.example.com')).toBe('blog');

    const failing = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const errors: Error[] = [];
    const empty = await watchDomains('https://api.example/api/v1/host/domains', { cachePath: join(root, 'other.json'), fetchImpl: failing, onError: (error) => errors.push(error) });
    cleanup.push(() => empty.close());
    expect(empty.current().sites.size).toBe(0);
    expect(empty.reloadFailures()).toBe(1);
    expect(errors[0]!.message).toContain('401');
  });
});
