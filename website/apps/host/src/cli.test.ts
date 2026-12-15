import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { parseServeArgs, startHost } from './cli.js';
import { tempDir } from './test/helpers.js';

const parse = (args: string[], env: Record<string, string> = {}) => parseServeArgs(args, env);
const message = (args: string[], env: Record<string, string> = {}) => {
  const result = parse(args, env);
  return result.ok ? '' : result.message;
};

describe('pb-host serve options', () => {
  it('has local defaults', () => {
    const result = parse(['serve']);
    expect(result).toEqual({
      ok: true,
      options: {
        host: '127.0.0.1',
        port: 8790,
        root: './host-store',
        sitesUrl: 'http://localhost:8790',
        allowedOrigins: ['http://localhost:5173', 'http://127.0.0.1:5173'],
        customDomains: {},
        limits: {},
      },
    });
  });

  it('reads every option, and the token only from the environment', () => {
    const result = parse(
      ['serve', '--addr', ':80', '--root', '/srv/pb', '--sites-url', 'https://sites.example', '--api-url', 'https://deploy.example',
        '--allow-origin', 'https://editor.example', '--custom-domain', 'WWW.Example.com=blog', '--keep-deploys', '5', '--max-file-mb', '2', '--max-deploy-mb', '10'],
      { PB_HOST_TOKEN: ' secret ' },
    );
    expect(result.ok && result.options).toEqual({
      host: '0.0.0.0',
      port: 80,
      root: '/srv/pb',
      sitesUrl: 'https://sites.example',
      apiUrl: 'https://deploy.example',
      allowedOrigins: ['https://editor.example'],
      customDomains: { 'www.example.com': 'blog' },
      token: 'secret',
      limits: { keepDeploys: 5, maxFileBytes: 2 << 20, maxDeployBytes: 10 << 20 },
    });
    expect(message(['serve', '--token', 'x'])).toContain("Unknown option '--token'");
  });

  it('will not listen beyond this computer without a token', () => {
    expect(message(['serve', '--addr', '0.0.0.0:8790'])).toContain('PB_HOST_TOKEN');
    expect(message(['serve', '--allow-origin', '*'])).toContain('PB_HOST_TOKEN');
    expect(parse(['serve', '--addr', '0.0.0.0:8790', '--allow-no-token']).ok).toBe(true);
    expect(parse(['serve', '--addr', '0.0.0.0:8790'], { PB_HOST_TOKEN: 't' }).ok).toBe(true);
    expect(parse(['serve', '--addr', '[::1]:8790']).ok).toBe(true);
  });

  it('explains bad options', () => {
    expect(message([])).toBe('No command given.');
    expect(message(['deploy'])).toContain('Unknown command');
    expect(message(['serve', '--addr', '8790'])).toContain('--addr must be');
    expect(message(['serve', '--addr', 'x:99999'])).toContain('--addr must be');
    expect(message(['serve', '--custom-domain', 'example.com'])).toContain('--custom-domain must be');
    expect(message(['serve', '--keep-deploys=-1'])).toContain('whole number');
    expect(message(['serve', '--max-file-mb', '0'])).toContain('above 0');
    expect(message(['serve', '--keep-deploys', '0'])).toContain('above 0');
    expect(message(['--help'])).toBe('');
  });

  it('reads the domain map\'s source, and its token only from the environment', () => {
    const url = 'https://api.example/api/v1/host/domains';
    expect(parse(['serve', '--domains', url], { PB_HOST_DOMAINS_TOKEN: ' t ' })).toMatchObject({ ok: true, options: { domains: url, domainsToken: 't' } });
    expect(parse(['serve'], { PB_HOST_DOMAINS: url, PB_HOST_DOMAINS_TOKEN: 't' })).toMatchObject({ ok: true, options: { domains: url } });
    const file = parse(['serve', '--domains', '/etc/pb/domains.json'], { PB_HOST_DOMAINS_TOKEN: 't' });
    expect(file.ok && file.options.domains).toBe('/etc/pb/domains.json');
    expect(file.ok && file.options.domainsToken).toBeUndefined();
    expect(message(['serve', '--domains', url])).toContain('$PB_HOST_DOMAINS_TOKEN');
    expect(message(['serve', '--domains-token', 'x'])).toContain("Unknown option '--domains-token'");
  });

  it('needs https for the domain map, unless pb-api is on this computer or at an internal name', () => {
    const env = { PB_HOST_DOMAINS_TOKEN: 't' };
    for (const url of ['http://pb-api:8080/api/v1/host/domains', 'http://127.0.0.1:8080/x', 'http://localhost:8080/x', 'http://[::1]:8080/x', 'HTTPS://api.example/x']) {
      expect(parse(['serve', '--domains', url], env).ok).toBe(true);
    }
    expect(message(['serve', '--domains', 'http://api.example/api/v1/host/domains'], env)).toContain('https');
    expect(message(['serve', '--domains', 'http://10.0.0.5/x'], env)).toContain('https');
    expect(message(['serve', '--domains', 'http://[fd00::1]:8080/x'], env)).toContain('https');
  });

  it('starts with a domain map pb-api cannot give yet, and never logs its token', async () => {
    const root = await tempDir();
    const result = parse(['serve', '--addr', '127.0.0.1:0', '--root', root, '--domains', 'http://127.0.0.1:1/api/v1/host/domains'], { PB_HOST_DOMAINS_TOKEN: 'secret-token' });
    if (!result.ok) throw new Error(result.message);
    await writeFile(join(root, 'domains-cache.json'), '{"items":[{"domain":"www.example.com","site":"blog"}]}');
    let log = '';
    const { server, host } = await startHost(result.options, { stdout: () => undefined, stderr: (text) => (log += text) });
    try {
      expect(host.productionUrl('blog')).toBe('http://www.example.com');
      expect(log).toContain('reading the domain map failed');
      expect(log).not.toContain('secret-token');
      expect(await readFile(join(root, 'domains-cache.json'), 'utf8')).toContain('www.example.com');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts a server', async () => {
    const root = await tempDir();
    const result = parse(['serve', '--addr', '127.0.0.1:0', '--root', root, '--sites-url', 'http://localhost:1234']);
    if (!result.ok) throw new Error(result.message);
    const { server, host } = await startHost(result.options, { stdout: () => undefined, stderr: () => undefined });
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await response.text()).toBe('ok\n');
      expect(host.previewUrl('blog', 'abcdefghijkl')).toBe('http://abcdefghijkl--blog.localhost:1234');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});
