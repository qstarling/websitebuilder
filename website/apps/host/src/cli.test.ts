import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { main, parseServeArgs, startHost } from './cli.js';
import { HostStore } from './store.js';
import { deployTo, tempDir } from './test/helpers.js';
import { buildInfo, versionLine } from './version.js';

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
    expect(message(['serve', '--csp', 'strict'])).toContain('--csp must be manifest, default, off');
    expect(message(['serve', '--hsts-max-age=-1'])).toContain('--hsts-max-age needs');
    expect(parse(['serve', '--csp', 'off', '--hsts-max-age', '0'])).toMatchObject({ ok: true, options: { csp: 'off', hstsMaxAge: 0 } });
    expect(message(['--help'])).toBe('');
  });

  it('reads the domain map\'s source, and its token only from the environment', () => {
    const url = 'https://api.example/api/v1/host/domains';
    expect(parse(['serve', '--domains', url], { PB_HOST_DOMAINS_TOKEN: ' t ' })).toMatchObject({ ok: true, options: { domains: url, domainsToken: 't' } });
    expect(parse(['serve'], { PB_HOST_DOMAINS: url, PB_HOST_DOMAINS_TOKEN: 't' })).toMatchObject({ ok: true, options: { domains: url } });
    const file = parse(['serve', '--domains', '/etc/pb/domains.json'], { PB_HOST_DOMAINS_TOKEN: 't' });
    expect(file.ok && file.options.domains).toBe('/etc/pb/domains.json');
    expect(file.ok && file.options.domainsToken).toBeUndefined();
    // The same token reads the linked files, with or without a domain map.
    expect(file.ok && file.options.adminToken).toBe('t');
    expect(parse(['serve'], { PB_HOST_DOMAINS_TOKEN: 't' })).toMatchObject({ ok: true, options: { adminToken: 't' } });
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

/** Runs the command line, collecting what it prints. */
async function runMain(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {}, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
  return { code, stdout, stderr };
}

describe('pb-host version, check and backup', () => {
  it('prints the version', async () => {
    expect(await runMain('version')).toEqual({ code: 0, stdout: 'pb-host 0.1.0-dev\n', stderr: '' });
    expect(JSON.parse((await runMain('version', '--json')).stdout)).toEqual({ version: '0.1.0-dev', commit: '', date: '' });
  });

  it('reads a release build\'s version beside the module', async () => {
    const dir = await tempDir();
    try {
      const base = pathToFileURL(join(dir, 'dist', 'version.js')).href;
      expect(buildInfo(base).version).toBe('0.0.0-dev');
      await mkdir(join(dir, 'dist'));
      await writeFile(join(dir, 'dist', 'build-info.json'), '{"version":"1.2.3","commit":"0123456789abcdef0123","date":"2026-12-01T00:00:00.000Z"}');
      const info = buildInfo(base);
      expect(versionLine('pb-host', info)).toBe('pb-host 1.2.3 (commit 0123456789ab, 2026-12-01T00:00:00.000Z)\n');
      await writeFile(join(dir, 'dist', 'build-info.json'), '{"version":"1.2.4"}');
      expect(buildInfo(base)).toEqual({ version: '1.2.4', commit: '', date: '' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks and backs up a store', async () => {
    const dir = await tempDir();
    try {
      const root = join(dir, 'store');
      const store = await HostStore.open(root);
      await deployTo(store, 'blog', { 'index.html': 'home' }, { production: true });
      expect(await runMain('backup', '--root', root, '--out', join(dir, 'backup'))).toMatchObject({ code: 0, stdout: `backed up 1 sites, 1 deploys and 1 files to ${join(dir, 'backup')}\n` });
      expect(await runMain('check', '--root', join(dir, 'backup'), '--verify')).toMatchObject({ code: 0, stdout: 'checked 1 sites, 1 deploys and 1 files: 0 problems\n' });
      await writeFile(join(root, 'sites', 'blog', 'site.json'), '{}');
      const damaged = await runMain('check', '--root', root);
      expect(damaged.code).toBe(1);
      expect(damaged.stdout).toContain('problem: site blog: site.json has no production deploy id');
      expect(await runMain('check', '--root', join(dir, 'none'))).toMatchObject({ code: 1, stderr: expect.stringContaining('There is no pb-host store') });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('explains bad options', async () => {
    expect(await runMain('backup')).toMatchObject({ code: 2, stderr: expect.stringContaining('needs --out') });
    expect(await runMain('check', '--out', 'x')).toMatchObject({ code: 2, stderr: expect.stringContaining('--out is not an option of "pb-host check"') });
    expect(await runMain('version', 'extra')).toMatchObject({ code: 2 });
  });
});
