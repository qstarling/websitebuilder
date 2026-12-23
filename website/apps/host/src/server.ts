/**
 * The host's HTTP server. It answers three kinds of request, told apart by the `Host` header:
 *
 * - **Sites**, at `<site>.<domain>` (production), `<deploy id>--<site>.<domain>` (one deploy's preview), and any
 *   custom domain mapped to a site, statically or by pb-api's domain map. Read-only: GET and HEAD of the deployed files.
 * - **Internal** names, an IP address or a single label (`pb-host`, as a proxy's container reaches it): only
 *   `/healthz`, `/metrics`, `/tls/ask` and `/v1/admin/linked-files*`. Public site names always have a dot.
 * - **The deploy API**, at the API address (by default the bare `<domain>`, and always the loopback names):
 *
 *       GET  /healthz                                          liveness
 *       GET  /metrics                                          Prometheus metrics (with the token, when one is set)
 *       GET  /tls/ask?domain=<host>                            200 when a TLS proxy may get a certificate for <host>
 *       GET  /v1/sites/{site}                                  the site's addresses and production deploy
 *       GET  /v1/sites/{site}/deploys                          its deploys, newest first
 *       POST /v1/sites/{site}/deploys                          start a deploy: { files: [{ path, sha256, size }], production? }
 *       PUT  /v1/sites/{site}/deploys/{id}/files/{sha256}      upload one file the deploy is missing (raw body)
 *       POST /v1/sites/{site}/deploys/{id}/finish              finish it: serve its preview, and go live if asked
 *       POST /v1/sites/{site}/production                       make a finished deploy live: { deploy }
 *       GET  /v1/admin/linked-files                            the asset pipeline files kept deploys link (for pb-api): { files, sites }, each
 *                                                              site's { files, deployers, unscoped }
 *       POST /v1/admin/linked-files/hold                       the same, and hold deploy finishes: { files, sites, hold, holdMs }
 *       POST /v1/admin/linked-files/release?hold=<id>          end that hold
 *
 * Every API request needs a deploy token from pb-api (`Authorization: Bearer pbdt1.…`, checked with `deployKeys`) for
 * its site and action, or the host's own token when one is set (the legacy single token, which reaches every site);
 * and every one that changes something needs the header `X-PB-Deploy: 1`, which a form on another website cannot
 * send. Browsers may call the API only from the origins in `allowedOrigins` (the editor).
 *
 *     Route                      Action a deploy token must allow
 *     GET site, GET deploys      read
 *     POST deploys               deploy, and promote when it is for production (checked once the body is read)
 *     PUT files                  deploy
 *     POST finish                deploy, and promote when the deploy is for production
 *     POST production            promote
 *
 * The `/v1/admin/linked-files` routes need a gc token pb-api signs for itself (`sub` pb-api, no site, `act` `["gc"]`),
 * checked with `deployKeys`, and answer 404 without them; no deploy token and no shared secret reaches them. pb-api holds deploy finishes while its image garbage collection marks what is in use, so no deploy goes live
 * linking an image the mark left out: finishes wait for the release, which comes within seconds, or for the hold to run
 * out (`holdMs`, 5 minutes; kept on disk, so a restart does not end it sooner), and a finish that waits longer than
 * `holdWaitMs` (2 minutes) is refused with a 503 `deploy-held`, to try again.
 *
 * Sites are served with the security headers in headers.ts: each page's Content-Security-Policy from its deploy's
 * `_headers` (or the host default), and HSTS when the sites URL is https.
 *
 * Every answer carries an `X-Request-ID` (the client's, when it sent a plausible one), and is logged once, with it,
 * as a structured entry. Entries never hold the token, other headers or query strings.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { GC_ACTION, GC_SUBJECT, HOST_AUDIENCE, TOKEN_PREFIX, TokenError, authorizeClaims, verifyToken, type DeployAction, type TokenClaims } from './deploy-tokens.js';
import type { KeySource } from './key-file.js';
import type { DomainMap, DomainSource } from './domain-map.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { contentTypeFor, isFingerprinted } from './content-types.js';
import { DEFAULT_CSP, SITE_HEADERS, forHttp, type CspMode } from './headers.js';
import { METRICS_CONTENT_TYPE, REQUEST_ID_HEADER, Registry, requestId } from './observe.js';
import { buildInfo } from './version.js';
import { PREVIEW_SEPARATOR, isDeployId, isSiteName } from './names.js';
import { HostError, pathSegments, resolveFile, type DeployRecord, type HostStore, type SiteRecord } from './store.js';

export const DEPLOY_HEADER = 'X-PB-Deploy';

export interface HostConfig {
  store: HostStore;
  /**
   * Where sites are served: a URL whose host name is the domain sites get subdomains of, e.g.
   * `https://sites.example.com` serves `blog` at `https://blog.sites.example.com`. Scheme and port are used only to
   * write the addresses the API reports; requests are matched on the host name alone.
   */
  sitesUrl: string;
  /** Where the deploy API is reached. Defaults to `sitesUrl` itself (the bare domain). Loopback names always reach it. */
  apiUrl?: string;
  /** Browser origins that may call the API (the editor's). `*` allows any. */
  allowedOrigins: readonly string[];
  /**
   * The legacy single token: when set, an API request carrying it as `Authorization: Bearer <token>` may do anything,
   * on every site.
   */
  token?: string;
  /**
   * pb-api's public keys, read at each request (they change in a rotation): when set, deploy tokens signed with them
   * are accepted, for their site and actions.
   */
  deployKeys?: KeySource;
  /** A token for `GET /metrics` alone, for a host with deploy keys and no legacy token. */
  metricsToken?: string;
  /** Where pages' Content-Security-Policy comes from (default `manifest`: the deploy's `_headers`, else DEFAULT_CSP). */
  csp?: CspMode;
  /** HSTS's max-age in seconds, sent only when `sitesUrl` is https; 0 sends none. Default one year. */
  hstsMaxAge?: number;
  /** The clock, in milliseconds (tests move it). */
  now?: () => number;
  /** Extra host names that serve a site's production deploy, e.g. `{ 'www.example.com': 'blog' }`. */
  customDomains?: Readonly<Record<string, string>>;
  /**
   * More custom domains, verified by pb-api, read at each request (they change while the host runs). A static custom
   * domain wins over the map's, and entries naming the host's own addresses are skipped.
   */
  domains?: DomainSource;
  /** Largest JSON body the API accepts (a deploy's file list), in bytes. */
  maxJsonBytes?: number;
  /** Receives one entry per request answered, and one per deploy event or internal error. */
  log?: (entry: LogEntry) => void;
}

/** A structured log entry: what happened (`msg`), and its details. */
export interface LogEntry {
  msg: string;
  [key: string]: string | number | boolean;
}

/** What the access log and metrics need to know about a request, filled in as it is routed. */
interface RequestInfo {
  host: string;
  /** The URL's path, without query or fragment. */
  path: string;
  /** A short, fixed name for what answered it, e.g. `GET /v1/sites/:site/deploys` or `site`: the metrics' label. */
  route: string;
  /** How an API request was authorised, and for a deploy token, its user and ID (never the token). */
  auth?: Auth;
}

/** How an API request was authorised. */
type Auth = { via: 'open' | 'legacy-token' } | { via: 'deploy-token'; claims: TokenClaims };

/** The log fields that say who made a change: the method, and a deploy token's user and token ID. */
function who(auth: Auth | undefined): Record<string, string> {
  if (auth === undefined) return {};
  return auth.via === 'deploy-token' ? { auth: auth.via, sub: auth.claims.sub, jti: auth.claims.jti } : { auth: auth.via };
}

/** How a request's host name maps onto the host. */
type Target =
  | { kind: 'api' }
  | { kind: 'site'; site: string; deploy?: string }
  | { kind: 'internal' }
  | { kind: 'unknown' };

/** The host name of a `Host` header, lowercased, without port or trailing dot. */
export function hostName(header: string | undefined): string {
  if (header === undefined) return '';
  let host = header.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? '' : host.slice(1, end);
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1) host = host.slice(0, colon);
  return host.replace(/\.$/, '');
}

/** An IP address or a name without a dot: a name only a neighbour (another container) reaches the host at. */
const isInternal = (host: string): boolean => host !== '' && (isIP(host) !== 0 || !host.includes('.'));

export const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

function sameToken(given: string, expected: string): boolean {
  // Compare digests, so neither the length nor the content of the token leaks through timing.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, details?: Record<string, unknown>): void {
  sendJson(res, status, { error: { code, message, ...details } });
}

function sendText(res: ServerResponse, status: number, text: string, head = false): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(head ? undefined : text);
}

/** Reads a JSON body of at most `limit` bytes. */
async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'] ?? NaN);
  if (declared > limit) throw new HostError(413, 'too-large', `The request is over ${limit} bytes.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > limit) throw new HostError(413, 'too-large', `The request is over ${limit} bytes.`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HostError(400, 'bad-request', 'The request body is not valid JSON.');
  }
}

export interface Host {
  /** The request handler, for `http.createServer`. */
  handle(req: IncomingMessage, res: ServerResponse): void;
  /** The production address of `site`: its static custom domain, else its primary one in the domain map, else its subdomain. */
  productionUrl(site: string): string;
  /** The preview address of one deploy. */
  previewUrl(site: string, deploy: string): string;
}

export function createHost(config: HostConfig): Host {
  const { store } = config;
  const sites = new URL(config.sitesUrl);
  if (sites.protocol !== 'http:' && sites.protocol !== 'https:') throw new Error('The sites URL must be http(s).');
  if (sites.pathname !== '/' || sites.search !== '' || sites.hash !== '') throw new Error('The sites URL must be an origin, without a path.');
  const domain = sites.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(domain) !== 0) throw new Error('Sites need a domain name (e.g. localhost or sites.example.com), not an IP address, to get subdomains.');
  const api = new URL(config.apiUrl ?? config.sitesUrl);
  const apiHost = api.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const suffix = `.${domain}`;
  /** Whether a custom domain would take one of the host's own names: the sites domain, a subdomain, or the API's. */
  const overlaps = (host: string) => host === domain || host.endsWith(suffix) || host === apiHost;
  const custom = new Map<string, string>();
  const customBySite = new Map<string, string>();
  for (const [name, site] of Object.entries(config.customDomains ?? {})) {
    const host = name.toLowerCase().replace(/\.$/, '');
    if (!isSiteName(site)) throw new Error(`Custom domain ${name}: ${JSON.stringify(site)} is not a valid site name.`);
    if (overlaps(host)) throw new Error(`Custom domain ${name} overlaps the sites domain or the API address.`);
    if (isInternal(host)) throw new Error(`Custom domain ${name} is an IP address or has no dot, so it is one of the host's internal names.`);
    custom.set(host, site);
    if (!customBySite.has(site)) customBySite.set(site, host);
  }
  const maxJsonBytes = config.maxJsonBytes ?? 8 << 20;
  const wildcardOrigin = config.allowedOrigins.includes('*');
  const log = config.log ?? (() => undefined);
  const registry = new Registry();
  const requests = registry.counter('pb_host_http_requests_total', 'HTTP requests answered, by route and status.', ['route', 'status']);
  const latency = registry.histogram('pb_host_http_request_duration_seconds', 'Time to answer an HTTP request, by route.', ['route']);
  const build = buildInfo();
  registry.info('pb_host_build_info', 'The running build: its version and commit.', { version: build.version, commit: build.commit });
  const authFailures = registry.counter('pb_host_auth_failures_total', 'API requests refused for their credentials, by reason.', ['reason']);
  const keys = config.deployKeys;
  if (keys !== undefined) {
    registry.sampled('pb_host_deploy_keys', 'Deploy keys in use (--deploy-keys).', 'gauge', () => keys.current().size);
    registry.sampled('pb_host_deploy_keys_reload_failures_total', 'Reloads of the deploy key file that failed; the last keys stay in use.',
      'counter', () => keys.reloadFailures?.() ?? 0);
  }
  const asks = registry.counter('pb_host_tls_ask_total', 'Answers to TLS certificate asks (GET /tls/ask), yes or no.', ['answer']);

  /** The domain map as served, worked out once per map: domain to site, and each site's primary domain. */
  let served: { from?: DomainMap; sites: Map<string, string>; primary: Map<string, string> } = { sites: new Map(), primary: new Map() };
  let rejected = 0;
  function mapped(): typeof served {
    const map = config.domains?.current();
    if (map === undefined || map === served.from) return served;
    const next = { from: map, sites: new Map<string, string>(), primary: new Map<string, string>() };
    for (const [host, site] of map.sites) {
      if (overlaps(host) || custom.has(host)) continue;
      next.sites.set(host, site);
      if (!next.primary.has(site)) next.primary.set(site, host);
    }
    rejected += map.rejected + map.sites.size - next.sites.size;
    served = next;
    return served;
  }
  const domains = config.domains;
  if (domains !== undefined) {
    registry.sampled('pb_host_domains', 'Custom domains served from the domain map (--domains).', 'gauge', () => mapped().sites.size);
    registry.sampled('pb_host_domains_reload_failures_total', 'Reloads of the domain map that failed; the last map stays in use.',
      'counter', () => domains.reloadFailures());
    registry.sampled('pb_host_domains_rejected_total', 'Domain map entries skipped, once per map: a bad name, a static custom domain\'s, or one of the host\'s own.',
      'counter', () => (mapped(), rejected));
  }
  const now = config.now ?? Date.now;
  const legacyToken = config.token || undefined;
  const metricsToken = config.metricsToken || undefined;
  const cspMode = config.csp ?? 'manifest';
  const https = sites.protocol === 'https:';
  const hstsMaxAge = config.hstsMaxAge ?? 31_536_000;
  /** A policy as sent: over plain http, without the upgrade to https that would break every request. */
  const policy = (csp: string) => (https ? csp : forHttp(csp));

  const siteOrigin = (label: string) => `${sites.protocol}//${label}.${sites.host}`;
  const productionUrl = (site: string) => {
    const domainName = customBySite.get(site) ?? mapped().primary.get(site);
    return domainName !== undefined ? `${sites.protocol}//${domainName}` : siteOrigin(site);
  };
  const previewUrl = (site: string, deploy: string) => siteOrigin(`${deploy}${PREVIEW_SEPARATOR}${site}`);

  function target(host: string): Target {
    if (host === apiHost || isLoopback(host)) return { kind: 'api' };
    if (isInternal(host)) return { kind: 'internal' };
    if (host.endsWith(suffix)) {
      const label = host.slice(0, -suffix.length);
      if (label.includes('.')) return { kind: 'unknown' };
      const split = label.indexOf(PREVIEW_SEPARATOR);
      if (split === -1) return isSiteName(label) ? { kind: 'site', site: label } : { kind: 'unknown' };
      const deploy = label.slice(0, split);
      const site = label.slice(split + PREVIEW_SEPARATOR.length);
      return isDeployId(deploy) && isSiteName(site) ? { kind: 'site', site, deploy } : { kind: 'unknown' };
    }
    const site = custom.get(host) ?? mapped().sites.get(host);
    return site !== undefined ? { kind: 'site', site } : { kind: 'unknown' };
  }

  function describeDeploy(deploy: DeployRecord, live: string | null) {
    return {
      id: deploy.id,
      site: deploy.site,
      status: deploy.status,
      createdAt: deploy.createdAt,
      ...(deploy.finishedAt !== undefined ? { finishedAt: deploy.finishedAt } : {}),
      fileCount: deploy.fileCount,
      bytes: deploy.bytes,
      ...(deploy.warnings !== undefined ? { warnings: deploy.warnings } : {}),
      previewUrl: previewUrl(deploy.site, deploy.id),
      production: deploy.id === live,
    };
  }

  async function describeSite(record: SiteRecord) {
    const live = record.production === null ? null : await store.getDeploy(record.site, record.production);
    return {
      site: record.site,
      productionUrl: productionUrl(record.site),
      production: live ? describeDeploy(live, live.id) : null,
    };
  }

  function originAllowed(origin: string): boolean {
    return wildcardOrigin || config.allowedOrigins.some((allowed) => allowed.toLowerCase() === origin.toLowerCase());
  }

  function bearer(req: IncomingMessage): string {
    const header = req.headers.authorization ?? '';
    return header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  }

  /** Refuses an API request for its credentials, counting why. */
  function refuse(reason: string, status: number, code: string, message: string): never {
    authFailures.inc(reason);
    throw new HostError(status, code, message);
  }

  /**
   * Who the request is: a deploy token's holder (checked, but not yet for a site or action), the legacy token's, or
   * anyone when the host has neither. Throws a 401 HostError otherwise.
   */
  function authenticate(req: IncomingMessage): Auth {
    const given = bearer(req);
    if (config.deployKeys !== undefined && given.startsWith(TOKEN_PREFIX)) {
      try {
        return { via: 'deploy-token', claims: verifyToken(given, config.deployKeys.current(), HOST_AUDIENCE, Math.floor(now() / 1000)) };
      } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        // A token of a key no longer listed (after a rotation, or a compromised key's removal) gets the answer of an
        // expired one, so a client asks for a new token once instead of failing.
        if (error.reason === 'expired' || error.reason === 'unknown-key') {
          refuse(error.reason, 401, 'token-expired', 'The deploy token has expired; get a new one from the account server.');
        }
        refuse(error.reason, 401, 'token-invalid', 'The deploy token is not valid here.');
      }
    }
    if (legacyToken !== undefined && sameToken(given, legacyToken)) return { via: 'legacy-token' };
    if (legacyToken === undefined && config.deployKeys === undefined) return { via: 'open' };
    return refuse(given === '' ? 'missing' : 'wrong-token', 401, 'unauthorized', 'The deploy token is missing or wrong.');
  }

  /** Checks that the request may do `action` on `site`: a deploy token must be for the site and allow it. */
  function authorise(auth: Auth, site: string, action: DeployAction): void {
    if (auth.via !== 'deploy-token') return;
    try {
      authorizeClaims(auth.claims, site, action);
    } catch (error) {
      if (!(error instanceof TokenError)) throw error;
      if (error.reason === 'wrong-site') refuse('wrong-site', 403, 'wrong-site', `This deploy token is not for the site ${site}.`);
      refuse(error.reason, 403, 'not-allowed', `This deploy token does not allow ${action === 'promote' ? 'changing production' : action === 'deploy' ? 'deploying' : 'reading'} on ${site}.`);
    }
  }

  /**
   * Checks that the request carries pb-api's gc token: its own (`sub` pb-api), for no site, allowing only `gc`. The
   * linked-file routes are off (404) without deploy keys.
   */
  function authoriseGC(req: IncomingMessage): void {
    if (keys === undefined) throw new HostError(404, 'not-found', 'There is nothing here.');
    const given = bearer(req);
    if (!given.startsWith(TOKEN_PREFIX)) refuse(given === '' ? 'missing' : 'wrong-token', 401, 'unauthorized', 'The linked files need pb-api\'s gc token.');
    try {
      const claims = verifyToken(given, keys.current(), HOST_AUDIENCE, Math.floor(now() / 1000));
      authorizeClaims(claims, undefined, GC_ACTION);
      if (claims.sub !== GC_SUBJECT || claims.act.length !== 1) throw new TokenError('not-allowed');
    } catch (error) {
      if (!(error instanceof TokenError)) throw error;
      const status = error.reason === 'wrong-site' || error.reason === 'not-allowed' ? 403 : 401;
      refuse(error.reason, status, status === 403 ? 'not-allowed' : 'token-invalid', 'The linked files need pb-api\'s gc token.');
    }
  }

  /** Whether the request may read the metrics: with the metrics token, the legacy token, or on an open host. */
  function metricsAllowed(req: IncomingMessage): boolean {
    const given = bearer(req);
    if (metricsToken !== undefined && sameToken(given, metricsToken)) return true;
    if (legacyToken !== undefined) return sameToken(given, legacyToken);
    return config.deployKeys === undefined && metricsToken === undefined;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, info: RequestInfo): Promise<void> {
    const { path } = info;
    const origin = req.headers.origin;
    if (!wildcardOrigin) res.setHeader('Vary', 'Origin');
    if (origin !== undefined && originAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', wildcardOrigin ? '*' : origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', `Authorization, Content-Type, ${DEPLOY_HEADER}`);
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (await handleOwn(req, res, info)) return;
    if (path === '/') {
      sendText(res, 200, 'pb-host: the deploy API is under /v1. Sites are served at their own addresses.\n');
      return;
    }
    if (!path.startsWith('/v1/')) {
      sendError(res, 404, 'not-found', 'There is nothing here.');
      return;
    }
    // A page on another site can make the browser send requests here; refuse any it was not allowed to make.
    if (origin !== undefined && !originAllowed(origin)) {
      sendError(res, 403, 'forbidden-origin', `Requests from ${origin} are not allowed. Start pb-host with --allow-origin ${origin} to allow them.`);
      return;
    }
    const auth = authenticate(req);
    info.auth = auth;
    const changes = req.method !== 'GET' && req.method !== 'HEAD';
    if (changes && req.headers[DEPLOY_HEADER.toLowerCase()] !== '1') {
      sendError(res, 403, 'missing-deploy-header', `Requests that change something need the header ${DEPLOY_HEADER}: 1.`);
      return;
    }

    const segments = path.slice('/v1/'.length).split('/');
    if (segments[0] !== 'sites' || segments[1] === undefined) {
      sendError(res, 404, 'not-found', 'There is nothing here.');
      return;
    }
    const site = segments[1];
    if (!isSiteName(site)) {
      sendError(res, 400, 'bad-site', 'Site names are 1 to 49 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.');
      return;
    }
    const rest = segments.slice(2);
    const route = `${req.method} ${rest.map((segment, index) => (index === 1 || index === 3 ? ':' : segment)).join('/')}`;
    // The same route with its parameters named, for the log and metrics: `POST /v1/sites/:site/deploys/:id/finish`.
    const names = [':id', ':sha256'];
    info.route = `${req.method} /v1/sites/:site${rest.map((segment, index) => `/${index === 1 || index === 3 ? names[(index - 1) / 2] : segment}`).join('')}`;

    switch (route) {
      case 'GET ': {
        authorise(auth, site, 'read');
        sendJson(res, 200, await describeSite(await store.getSite(site)));
        return;
      }
      case 'GET deploys': {
        authorise(auth, site, 'read');
        const live = (await store.getSite(site)).production;
        sendJson(res, 200, { deploys: (await store.listDeploys(site)).map((deploy) => describeDeploy(deploy, live)) });
        return;
      }
      case 'POST deploys': {
        authorise(auth, site, 'deploy');
        const body = await readJsonBody(req, maxJsonBytes);
        const files = (body as { files?: unknown } | null)?.files;
        const production = (body as { production?: unknown } | null)?.production === true;
        if (production) authorise(auth, site, 'promote');
        const token = auth.via === 'deploy-token' ? auth.claims : undefined;
        const { deploy, missing } = await store.createDeploy(site, files, production, token?.sub, token?.iat);
        log({ msg: 'deploy started', site, deploy: deploy.id, files: deploy.fileCount, missing: missing.length, production, ...who(auth) });
        sendJson(res, 201, { deploy: describeDeploy(deploy, (await store.getSite(site)).production), missing });
        return;
      }
      case 'PUT deploys/:/files/:': {
        authorise(auth, site, 'deploy');
        const [, id, , hash] = rest as [string, string, string, string];
        const limit = store.limits.maxFileBytes;
        if (Number(req.headers['content-length'] ?? NaN) > limit) throw new HostError(413, 'file-too-large', `Files can be at most ${limit} bytes.`);
        await store.putBlob(site, id, hash, req as AsyncIterable<Uint8Array>);
        res.writeHead(204);
        res.end();
        return;
      }
      case 'POST deploys/:/finish': {
        authorise(auth, site, 'deploy');
        // Finishing a production deploy makes it live.
        if ((await store.getDeploy(site, rest[1]!))?.production === true) authorise(auth, site, 'promote');
        const deploy = await store.finishDeploy(site, rest[1]!);
        const live = (await store.getSite(site)).production;
        log({ msg: 'deploy ready', site, deploy: deploy.id, live: deploy.id === live, ...who(auth) });
        for (const warning of deploy.warnings ?? []) log({ msg: 'deploy warning', site, deploy: deploy.id, warning });
        sendJson(res, 200, { deploy: describeDeploy(deploy, live) });
        return;
      }
      case 'POST production': {
        authorise(auth, site, 'promote');
        const body = await readJsonBody(req, maxJsonBytes);
        const id = (body as { deploy?: unknown } | null)?.deploy;
        if (!isDeployId(id)) throw new HostError(400, 'bad-request', 'Name the deploy to make live: { "deploy": "<id>" }.');
        const record = await store.setProduction(site, id);
        log({ msg: 'production changed', site, deploy: id, ...who(auth) });
        sendJson(res, 200, await describeSite(record));
        return;
      }
      default:
        // Not a route: any path could land here, so it gets no label of its own.
        info.route = 'api';
        sendError(res, 404, 'not-found', 'There is nothing here.');
    }
  }

  /** Whether a TLS proxy may get a certificate for `host`: a custom domain, or a live site's production subdomain. */
  async function mayCertify(host: string): Promise<boolean> {
    const where = target(host);
    // Previews are unbounded, and would use up the certificate authority's rate limits: they need a wildcard certificate.
    if (where.kind !== 'site' || where.deploy !== undefined) return false;
    return !host.endsWith(suffix) || (await store.getSite(where.site)).production !== null;
  }

  /**
   * Answers the routes of the host's own addresses, the API's and the internal ones: health, metrics, the TLS ask
   * and the linked files. Says whether it did.
   */
  async function handleOwn(req: IncomingMessage, res: ServerResponse, info: RequestInfo): Promise<boolean> {
    const { path } = info;
    if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      info.route = 'GET /healthz';
      sendText(res, 200, 'ok\n', req.method === 'HEAD');
      return true;
    }
    if (path === '/metrics' && req.method === 'GET') {
      info.route = 'GET /metrics';
      if (!metricsAllowed(req)) {
        sendError(res, 401, 'unauthorized', 'The metrics need the deploy token, or the metrics token.');
        return true;
      }
      const text = registry.text();
      res.writeHead(200, { 'Content-Type': METRICS_CONTENT_TYPE, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
      res.end(text);
      return true;
    }
    if (path === '/v1/admin/linked-files' && req.method === 'GET') {
      info.route = 'GET /v1/admin/linked-files';
      authoriseGC(req);
      sendJson(res, 200, await store.linkedFiles());
      return true;
    }
    if ((path === '/v1/admin/linked-files/hold' || path === '/v1/admin/linked-files/release') && req.method === 'POST') {
      info.route = `POST ${path}`;
      authoriseGC(req);
      if (path.endsWith('/hold')) {
        sendJson(res, 200, await store.holdLinkedFiles());
      } else {
        const hold = new URL(req.url ?? '/', 'http://host.invalid').searchParams.get('hold') ?? '';
        // A hold that already ended (its time ran out, or a newer one replaced it) needs nothing more.
        store.releaseHold(hold);
        sendJson(res, 200, {});
      }
      return true;
    }
    if (path === '/tls/ask' && req.method === 'GET') {
      info.route = 'GET /tls/ask';
      const allowed = await mayCertify(hostName(new URL(req.url ?? '/', 'http://host.invalid').searchParams.get('domain') ?? ''));
      asks.inc(allowed ? 'yes' : 'no');
      sendText(res, allowed ? 200 : 404, allowed ? 'ok\n' : 'This host does not serve that name.\n');
      return true;
    }
    return false;
  }

  async function serveFile(req: IncomingMessage, res: ServerResponse, deploy: DeployRecord, path: string, status: number): Promise<void> {
    const file = deploy.files[path]!;
    const etag = `"${file.sha256}"`;
    const type = contentTypeFor(path);
    // A deploy's own policy is for its pages: anything else keeps the host's.
    const own = cspMode === 'manifest' && type.startsWith('text/html') ? deploy.headers?.[path]?.csp : undefined;
    if (own !== undefined) res.setHeader('Content-Security-Policy', policy(own));
    res.setHeader('Content-Type', type);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', status === 200 && isFingerprinted(path) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
    if (status === 200 && req.headers['if-none-match'] === etag) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.setHeader('Content-Length', file.size);
    res.writeHead(status);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = store.openBlob(file.sha256);
    stream.on('error', (error) => {
      log({ msg: 'cannot read a file', site: deploy.site, deploy: deploy.id, path, error: error.message });
      res.destroy(error);
    });
    stream.pipe(res);
  }

  async function handleSite(req: IncomingMessage, res: ServerResponse, where: { site: string; deploy?: string }, rawPath: string): Promise<void> {
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    for (const [name, value] of Object.entries(SITE_HEADERS)) res.setHeader(name, value);
    if (cspMode !== 'off') res.setHeader('Content-Security-Policy', policy(DEFAULT_CSP));
    const preview = where.deploy !== undefined;
    // Previews are for people to look at, not for search engines to index next to the real site.
    if (preview) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendText(res, 405, 'Sites are read-only.\n');
      return;
    }
    const head = req.method === 'HEAD';
    const id = where.deploy ?? (await store.getSite(where.site)).production;
    const deploy = id === null ? null : await store.getDeploy(where.site, id);
    if (!deploy || deploy.status !== 'ready') {
      sendText(res, 404, preview ? 'There is no such preview.\n' : 'Nothing has been published to this site yet.\n', head);
      return;
    }
    const segments = pathSegments(rawPath);
    if (segments === undefined) {
      sendText(res, 400, 'Bad address.\n', head);
      return;
    }
    if (preview && segments.length === 1 && segments[0] === 'robots.txt') {
      sendText(res, 200, 'User-agent: *\nDisallow: /\n', head);
      return;
    }
    // Paths are only ever looked up in the deploy's file list, so "..", "%2F" and the like simply find nothing. The
    // host reads `_headers` itself; it is not one of the site's pages.
    const path = resolveFile(deploy.files, segments, rawPath.endsWith('/') && segments.length > 0);
    if (path !== undefined && path !== '_headers') {
      await serveFile(req, res, deploy, path, 200);
      return;
    }
    if (Object.hasOwn(deploy.files, '404.html')) {
      await serveFile(req, res, deploy, '404.html', 404);
      return;
    }
    sendText(res, 404, 'Not found.\n', head);
  }

  async function route(req: IncomingMessage, res: ServerResponse, info: RequestInfo): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Browsers ignore HSTS over plain http, so it is only sent when the sites are https. Without includeSubDomains: a
    // custom apex domain would otherwise force https on its owner's other subdomains.
    if (https && hstsMaxAge > 0) res.setHeader('Strict-Transport-Security', `max-age=${hstsMaxAge}`);
    if (!info.path.startsWith('/')) {
      sendText(res, 400, 'Bad address.\n');
      return;
    }
    const where = target(info.host);
    if (where.kind === 'unknown') {
      info.route = 'unknown-host';
      sendText(res, 421, `This server does not serve ${JSON.stringify(info.host)}.\n`);
      return;
    }
    if (where.kind === 'api') {
      info.route = req.method === 'OPTIONS' ? 'preflight' : 'api';
      await handleApi(req, res, info);
    } else if (where.kind === 'internal') {
      info.route = 'internal';
      if (!(await handleOwn(req, res, info))) sendError(res, 404, 'not-found', 'There is nothing here.');
    } else {
      info.route = 'site';
      await handleSite(req, res, where, info.path);
    }
  }

  /**
   * Gives the request an ID, echoed in X-Request-ID, and once it is answered (or the client has gone) logs it and
   * counts it. The entry has the host name, method, route and path; never the query string or headers, where
   * tokens travel.
   */
  function observe(req: IncomingMessage, res: ServerResponse): RequestInfo {
    const start = process.hrtime.bigint();
    const id = requestId(req.headers[REQUEST_ID_HEADER.toLowerCase()]);
    res.setHeader(REQUEST_ID_HEADER, id);
    const info: RequestInfo = {
      host: hostName(req.headers.host),
      path: (req.url ?? '/').split('?')[0]!.split('#')[0]!,
      route: 'unmatched',
    };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      // A client that left before the answer was sent: logged as nginx does, with 499.
      const status = res.writableFinished ? res.statusCode : 499;
      requests.inc(info.route, String(status));
      latency.observe(seconds, info.route);
      log({
        msg: 'request', request_id: id, method: req.method ?? '', host: info.host, path: info.path.slice(0, 512),
        route: info.route, status, duration_ms: Math.round(seconds * 1e6) / 1e3, ...who(info.auth),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    return info;
  }

  return {
    handle(req, res) {
      const info = observe(req, res);
      route(req, res, info).catch((error: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (error instanceof HostError) {
          // The client may still be sending a body the handler stopped reading; do not keep the connection.
          if (!req.complete) res.setHeader('Connection', 'close');
          sendError(res, error.status, error.code, error.message, error.details);
          return;
        }
        log({ msg: 'internal error', request_id: String(res.getHeader(REQUEST_ID_HEADER)), error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
        sendError(res, 500, 'internal', 'Something went wrong on the host. Its log has the details.');
      });
    },
    productionUrl,
    previewUrl,
  };
}
