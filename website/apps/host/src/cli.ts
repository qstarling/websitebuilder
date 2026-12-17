/**
 * The command line of the host: `serve`, and the operator's `check`, `backup` and `version`. Parsing `serve` is
 * separate from starting, so it can be tested.
 */

import { createServer, type Server } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isUrlSource, watchDomains } from './domain-map.js';
import { watchKeyFile } from './key-file.js';
import { CSP_MODES, type CspMode } from './headers.js';
import { createHost, hostName, isLoopback, type Host, type LogEntry } from './server.js';
import { backupStore } from './backup.js';
import { checkStore } from './check.js';
import { HostStore, type StoreLimits } from './store.js';
import { buildInfo, versionLine } from './version.js';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const USAGE = `Usage: pb-host serve [options]
       pb-host check [--root <dir>] [--verify]
       pb-host backup [--root <dir>] --out <dir>
       pb-host version [--json]

Hosts sites deployed with "pb deploy" or the editor: each site at its own subdomain, every deploy at a
preview address of its own, and production switchable between deploys (promote and roll back).

Options:
      --addr <host:port>       Address to listen on (default: 127.0.0.1:8790)
      --root <dir>             Folder to keep deploys in (default: ./host-store)
      --sites-url <url>        Where sites are served: <site>.<host of this URL> (default: http://localhost:<port>)
      --api-url <url>          Where the deploy API is reached (default: --sites-url itself)
      --allow-origin <origin>  A browser origin that may deploy (the editor); repeatable
                               (default: http://localhost:5173 and http://127.0.0.1:5173)
      --custom-domain <host=site>  Also serve a site's production deploy at <host>; repeatable
      --deploy-keys <file>     pb-api's public keys (pb-api keys generate): accept its deploy tokens,
                               each for one site and user (default: $PB_HOST_DEPLOY_KEYS)
      --domains <url|file>     Also serve the custom domains pb-api has verified: its /api/v1/host/domains,
                               read every 30 seconds with the token in $PB_HOST_DOMAINS_TOKEN (https, unless
                               on this computer or an internal name), or a file of the same JSON
                               (default: $PB_HOST_DOMAINS)
      --csp <mode>             Pages' Content-Security-Policy: manifest (each deploy's _headers, else the
                               host's default), default (the host's for every page) or off (default: manifest)
      --hsts-max-age <s>       HSTS max-age, sent when --sites-url is https; 0 sends none (default: 31536000)
      --keep-deploys <n>       Finished deploys kept per site besides production (default: 20)
      --max-file-mb <n>        Largest file in a deploy (default: 100)
      --max-deploy-mb <n>      Largest deploy, all files together (default: 1024)
      --allow-no-token         Listen on a non-loopback address, or allow every origin, without a token or keys
  -h, --help                   Show this help

Other commands:
  check                        Check a store (--root), or a backup of one, changing nothing; exit 1 on any problem.
                               --verify also reads every file and compares it with its SHA-256
  backup                       Copy the store (--root) to a new folder (--out), safe while the host runs
  version                      Print the build's version and commit (--json: as JSON)

With --deploy-keys, deploys need a deploy token from pb-api for their site. The legacy single token, which
may deploy to every site, is read from $PB_HOST_TOKEN; $PB_HOST_METRICS_TOKEN, when set, also reads /metrics.
Without a token or keys, the host only listens on a loopback address. $PB_HOST_DOMAINS_TOKEN, when set, also lets
pb-api read GET /v1/admin/linked-files, the asset files deploys link, for its asset garbage collector.
`;

export interface ServeOptions {
  host: string;
  port: number;
  root: string;
  sitesUrl: string;
  apiUrl?: string;
  allowedOrigins: string[];
  customDomains: Record<string, string>;
  token?: string;
  /** The file of pb-api's public keys, read when the host starts and again whenever it changes. */
  deployKeys?: string;
  /** pb-api's domain map (a URL) or a file of it, read when the host starts and again whenever it changes. */
  domains?: string;
  /** The token pb-api's domain map needs, for a URL. */
  domainsToken?: string;
  metricsToken?: string;
  /** pb-api's host token, which also reads the linked files (`$PB_HOST_DOMAINS_TOKEN`). */
  adminToken?: string;
  csp?: CspMode;
  hstsMaxAge?: number;
  limits: Partial<StoreLimits>;
}

const DEFAULT_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

function positiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) === 0) throw new Error(`${flag} needs a whole number above 0.`);
  return Number(value);
}

/** Checks pb-api's domain map URL, and returns the token it travels with: over https, unless it stays inside. */
function domainsUrlToken(source: string, token: string | undefined): string {
  const url = new URL(source);
  const host = hostName(url.host);
  if (url.protocol === 'http:' && !isLoopback(host) && (isIP(host) !== 0 || host.includes('.'))) {
    throw new Error(`--domains must be an https URL, unless pb-api is on this computer or at an internal name (e.g. http://pb-api:8080), not ${JSON.stringify(source)}.`);
  }
  if (token === undefined) throw new Error('--domains with a URL needs pb-api\'s host token (PB_API_HOST_TOKEN) in $PB_HOST_DOMAINS_TOKEN.');
  return token;
}

/** Reads `serve`'s options, or explains what is wrong with them. Never starts anything. */
export function parseServeArgs(argv: readonly string[], env: Record<string, string | undefined>): { ok: true; options: ServeOptions } | { ok: false; message: string } {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        addr: { type: 'string' },
        root: { type: 'string' },
        'sites-url': { type: 'string' },
        'api-url': { type: 'string' },
        'allow-origin': { type: 'string', multiple: true },
        'custom-domain': { type: 'string', multiple: true },
        'keep-deploys': { type: 'string' },
        'max-file-mb': { type: 'string' },
        'max-deploy-mb': { type: 'string' },
        'allow-no-token': { type: 'boolean' },
        'deploy-keys': { type: 'string' },
        domains: { type: 'string' },
        csp: { type: 'string' },
        'hsts-max-age': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) return { ok: false, message: '' };
    if (positionals[0] !== 'serve' || positionals.length > 1) throw new Error(positionals.length === 0 ? 'No command given.' : `Unknown command "${positionals.join(' ')}".`);

    const addr = values.addr ?? '127.0.0.1:8790';
    const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d{1,5})$/.exec(addr);
    if (!match || Number(match[3]) > 65535) throw new Error(`--addr must be <host>:<port>, e.g. 127.0.0.1:8790, not ${JSON.stringify(addr)}.`);
    const host = match[1] ?? (match[2] === '' ? '0.0.0.0' : match[2]!);
    const port = Number(match[3]);

    const customDomains: Record<string, string> = {};
    for (const entry of values['custom-domain'] ?? []) {
      const [name, site, ...extra] = entry.split('=');
      if (!name || !site || extra.length > 0) throw new Error(`--custom-domain must be <host>=<site>, e.g. www.example.com=blog, not ${JSON.stringify(entry)}.`);
      customDomains[name.trim().toLowerCase()] = site.trim();
    }
    const allowedOrigins = values['allow-origin'] ?? DEFAULT_ORIGINS;
    const token = env.PB_HOST_TOKEN?.trim() || undefined;
    const deployKeys = values['deploy-keys'] ?? (env.PB_HOST_DEPLOY_KEYS?.trim() || undefined);
    const metricsToken = env.PB_HOST_METRICS_TOKEN?.trim() || undefined;
    const domains = values.domains ?? (env.PB_HOST_DOMAINS?.trim() || undefined);
    const adminToken = env.PB_HOST_DOMAINS_TOKEN?.trim() || undefined;
    const domainsToken = domains !== undefined && isUrlSource(domains) ? domainsUrlToken(domains, adminToken) : undefined;
    const csp = values.csp;
    if (csp !== undefined && !(CSP_MODES as readonly string[]).includes(csp)) throw new Error(`--csp must be ${CSP_MODES.join(', ')}, not ${JSON.stringify(csp)}.`);
    const hsts = values['hsts-max-age'];
    if (hsts !== undefined && !/^\d{1,10}$/.test(hsts)) throw new Error('--hsts-max-age needs a whole number of seconds (0 sends no HSTS).');
    if (token === undefined && deployKeys === undefined && !values['allow-no-token']) {
      if (!isLoopback(host)) throw new Error(`Listening on ${host} lets other computers deploy. Pass --deploy-keys (pb-api's keys) or set $PB_HOST_TOKEN, or pass --allow-no-token if something in front of the host checks who deploys.`);
      if (allowedOrigins.includes('*')) throw new Error('--allow-origin * lets every website deploy from your browser. Pass --deploy-keys or set $PB_HOST_TOKEN, or pass --allow-no-token.');
    }
    const mb = (value: number | undefined) => (value === undefined ? undefined : value * 1024 * 1024);
    const limits: Partial<StoreLimits> = {};
    // At least one, or a preview would be deleted as soon as it is finished.
    const keep = positiveInt(values['keep-deploys'], '--keep-deploys');
    const maxFile = mb(positiveInt(values['max-file-mb'], '--max-file-mb'));
    const maxDeploy = mb(positiveInt(values['max-deploy-mb'], '--max-deploy-mb'));
    if (keep !== undefined) limits.keepDeploys = keep;
    if (maxFile !== undefined) limits.maxFileBytes = maxFile;
    if (maxDeploy !== undefined) limits.maxDeployBytes = maxDeploy;

    return {
      ok: true,
      options: {
        host,
        port,
        root: values.root ?? './host-store',
        sitesUrl: values['sites-url'] ?? `http://localhost:${port}`,
        ...(values['api-url'] !== undefined ? { apiUrl: values['api-url'] } : {}),
        allowedOrigins,
        customDomains,
        ...(token !== undefined ? { token } : {}),
        ...(deployKeys !== undefined ? { deployKeys } : {}),
        ...(domains !== undefined ? { domains } : {}),
        ...(domainsToken !== undefined ? { domainsToken } : {}),
        ...(metricsToken !== undefined ? { metricsToken } : {}),
        ...(adminToken !== undefined ? { adminToken } : {}),
        ...(csp !== undefined ? { csp: csp as CspMode } : {}),
        ...(hsts !== undefined ? { hstsMaxAge: Number(hsts) } : {}),
        limits,
      },
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Opens the store and starts listening. Resolves once the server accepts connections. */
export async function startHost(options: ServeOptions, io: Io): Promise<{ server: Server; host: Host }> {
  const log = (entry: LogEntry) => io.stderr(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
  const keyFile = options.deployKeys;
  const deployKeys = keyFile === undefined
    ? undefined
    : await watchKeyFile(keyFile, {
        onError: (error) => log({ msg: 'reloading the deploy keys failed; the last keys stay in use', file: keyFile, error: error.message }),
      });
  const store = await HostStore.open(options.root, options.limits);
  const domainSource = options.domains;
  const domains = domainSource === undefined
    ? undefined
    : await watchDomains(domainSource, {
        cachePath: join(options.root, 'domains-cache.json'),
        ...(options.domainsToken !== undefined ? { token: options.domainsToken } : {}),
        onError: (error) => log({ msg: 'reading the domain map failed; the last good map stays in use', source: domainSource, error: error.message }),
      });
  const host = createHost({
    ...(deployKeys !== undefined ? { deployKeys } : {}),
    ...(domains !== undefined ? { domains } : {}),
    ...(options.metricsToken !== undefined ? { metricsToken: options.metricsToken } : {}),
    ...(options.adminToken !== undefined ? { adminToken: options.adminToken } : {}),
    ...(options.csp !== undefined ? { csp: options.csp } : {}),
    ...(options.hstsMaxAge !== undefined ? { hstsMaxAge: options.hstsMaxAge } : {}),
    store,
    sitesUrl: options.sitesUrl,
    ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
    allowedOrigins: options.allowedOrigins,
    customDomains: options.customDomains,
    ...(options.token !== undefined ? { token: options.token } : {}),
    // One JSON object a line, for log collectors.
    log,
  });
  const server = createServer(host.handle);
  server.once('close', () => {
    deployKeys?.close();
    domains?.close();
  });
  // Slow clients must not hold connections open forever.
  server.headersTimeout = 30_000;
  server.requestTimeout = 10 * 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await store.prune();
  return { server, host };
}

const TOOLS = { check: ['root', 'verify'], backup: ['root', 'out'], version: ['json'] } as const;
type Tool = keyof typeof TOOLS;
const isTool = (value: string | undefined): value is Tool => value !== undefined && Object.hasOwn(TOOLS, value);

/** Reads the options of `check`, `backup` or `version`, refusing another command's. */
function parseToolArgs(command: Tool, argv: readonly string[]) {
  const { values } = parseArgs({
    args: [...argv],
    options: { root: { type: 'string' }, out: { type: 'string' }, verify: { type: 'boolean' }, json: { type: 'boolean' } },
  });
  const extra = Object.keys(values).find((key) => !(TOOLS[command] as readonly string[]).includes(key));
  if (extra !== undefined) throw new Error(`--${extra} is not an option of "pb-host ${command}".`);
  if (command === 'backup' && values.out === undefined) throw new Error('"pb-host backup" needs --out <dir>.');
  return { ...values, root: values.root ?? './host-store' };
}

/** Runs `check`, `backup` or `version`, returning the exit code. */
async function tool(command: Tool, argv: readonly string[], io: Io): Promise<number> {
  let values: ReturnType<typeof parseToolArgs>;
  try {
    values = parseToolArgs(command, argv);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  try {
    if (command === 'version') {
      io.stdout(values.json ? `${JSON.stringify(buildInfo())}\n` : versionLine('pb-host', buildInfo()));
      return 0;
    }
    if (command === 'backup') {
      const done = await backupStore(values.root, values.out!, (line) => io.stderr(`${line}\n`));
      io.stdout(`backed up ${done.sites} sites, ${done.deploys} deploys and ${done.blobs} files to ${values.out}\n`);
      return 0;
    }
    const report = await checkStore(values.root, { verify: values.verify ?? false });
    for (const [label, lines] of [['problem', report.problems], ['warning', report.warnings], ['note', report.notes]] as const) {
      for (const line of lines) io.stdout(`${label}: ${line}\n`);
    }
    io.stdout(`checked ${report.sites} sites, ${report.deploys} deploys and ${report.blobs} files: ${report.problems.length} problems\n`);
    return report.problems.length > 0 ? 1 : 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** Runs the command line. Returns the exit code, or null while `serve` keeps serving. */
export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: Io): Promise<number | null> {
  if (isTool(argv[0])) return tool(argv[0], argv.slice(1), io);
  const parsed = parseServeArgs(argv, env);
  if (!parsed.ok) {
    if (parsed.message === '') {
      io.stdout(USAGE);
      return 0;
    }
    io.stderr(`${parsed.message}\n\n${USAGE}`);
    return 2;
  }
  const { options } = parsed;
  try {
    const { host } = await startHost(options, io);
    const api = options.apiUrl ?? options.sitesUrl;
    io.stdout(
      `pb-host listening on ${options.host}:${options.port}, keeping deploys in ${options.root}\n` +
        `  deploy API:  ${api}\n` +
        `  sites:       ${host.productionUrl('<site>')}\n` +
        `  previews:    ${host.previewUrl('<site>', '<deploy>')}\n` +
        (options.deployKeys !== undefined ? `  deploy keys: ${options.deployKeys} (deploy tokens from pb-api, one site each)\n` : '') +
        (options.domains !== undefined ? `  domain map:  ${options.domains}\n` : '') +
        (options.token !== undefined || options.deployKeys !== undefined
          ? ''
          : isLoopback(options.host)
            ? '  no deploy token: only this computer can deploy\n'
            : '  no deploy token: anyone who can reach this address can deploy\n'),
    );
    if (options.token !== undefined) {
      io.stderr(
        options.deployKeys !== undefined
          ? 'warning: $PB_HOST_TOKEN is set beside --deploy-keys. The legacy token bypasses the per-site checks of deploy tokens: whoever holds it can deploy to every site. Unset it once every client uses pb-api.\n'
          : 'warning: $PB_HOST_TOKEN is the legacy single deploy token, which can deploy to every site. Prefer --deploy-keys with pb-api\'s deploy tokens.\n',
      );
    }
    return null;
  } catch (error) {
    io.stderr(`Cannot start: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
