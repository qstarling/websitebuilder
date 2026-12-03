/**
 * The host's HTTP server. It answers two kinds of request, told apart by the `Host` header:
 *
 * - **Sites**, at `<site>.<domain>` (production), `<deploy id>--<site>.<domain>` (one deploy's preview), and any
 *   custom domain mapped to a site. Read-only: GET and HEAD of the deployed files.
 * - **The deploy API**, at the API address (by default the bare `<domain>`, and always the loopback names):
 *
 *       GET  /healthz                                          liveness
 *       GET  /metrics                                          Prometheus metrics (with the token, when one is set)
 *       GET  /v1/sites/{site}                                  the site's addresses and production deploy
 *       GET  /v1/sites/{site}/deploys                          its deploys, newest first
 *       POST /v1/sites/{site}/deploys                          start a deploy: { files: [{ path, sha256, size }], production? }
 *       PUT  /v1/sites/{site}/deploys/{id}/files/{sha256}      upload one file the deploy is missing (raw body)
 *       POST /v1/sites/{site}/deploys/{id}/finish              finish it: serve its preview, and go live if asked
 *       POST /v1/sites/{site}/production                       make a finished deploy live: { deploy }
 *
 * Every API request needs the token (`Authorization: Bearer <token>`) when one is set, and every one that changes
 * something needs the header `X-PB-Deploy: 1`, which a form on another website cannot send. Browsers may call the
 * API only from the origins in `allowedOrigins` (the editor).
 *
 * Every answer carries an `X-Request-ID` (the client's, when it sent a plausible one), and is logged once, with it,
 * as a structured entry. Entries never hold the token, other headers or query strings.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { contentTypeFor, isFingerprinted } from './content-types.js';
import { METRICS_CONTENT_TYPE, REQUEST_ID_HEADER, Registry, requestId } from './observe.js';
import { PREVIEW_SEPARATOR, isDeployId, isSiteName } from './names.js';
import { HostError, type DeployRecord, type HostStore, type SiteRecord } from './store.js';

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
  /** When set, every API request must carry it as `Authorization: Bearer <token>`. */
  token?: string;
  /** Extra host names that serve a site's production deploy, e.g. `{ 'www.example.com': 'blog' }`. */
  customDomains?: Readonly<Record<string, string>>;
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
}

/** How a request's host name maps onto the host. */
type Target =
  | { kind: 'api' }
  | { kind: 'site'; site: string; deploy?: string }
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

const isLoopback = (host: string): boolean =>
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
  /** The production address of `site`: its custom domain, if it has one, or its subdomain. */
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
  const custom = new Map<string, string>();
  const customBySite = new Map<string, string>();
  for (const [name, site] of Object.entries(config.customDomains ?? {})) {
    const host = name.toLowerCase().replace(/\.$/, '');
    if (!isSiteName(site)) throw new Error(`Custom domain ${name}: ${JSON.stringify(site)} is not a valid site name.`);
    if (host === domain || host.endsWith(suffix) || host === apiHost) throw new Error(`Custom domain ${name} overlaps the sites domain or the API address.`);
    custom.set(host, site);
    if (!customBySite.has(site)) customBySite.set(site, host);
  }
  const maxJsonBytes = config.maxJsonBytes ?? 8 << 20;
  const wildcardOrigin = config.allowedOrigins.includes('*');
  const log = config.log ?? (() => undefined);
  const registry = new Registry();
  const requests = registry.counter('pb_host_http_requests_total', 'HTTP requests answered, by route and status.', ['route', 'status']);
  const latency = registry.histogram('pb_host_http_request_duration_seconds', 'Time to answer an HTTP request, by route.', ['route']);

  const siteOrigin = (label: string) => `${sites.protocol}//${label}.${sites.host}`;
  const productionUrl = (site: string) => {
    const domainName = customBySite.get(site);
    return domainName !== undefined ? `${sites.protocol}//${domainName}` : siteOrigin(site);
  };
  const previewUrl = (site: string, deploy: string) => siteOrigin(`${deploy}${PREVIEW_SEPARATOR}${site}`);

  function target(host: string): Target {
    if (host === apiHost || isLoopback(host)) return { kind: 'api' };
    if (host.endsWith(suffix)) {
      const label = host.slice(0, -suffix.length);
      if (label.includes('.')) return { kind: 'unknown' };
      const split = label.indexOf(PREVIEW_SEPARATOR);
      if (split === -1) return isSiteName(label) ? { kind: 'site', site: label } : { kind: 'unknown' };
      const deploy = label.slice(0, split);
      const site = label.slice(split + PREVIEW_SEPARATOR.length);
      return isDeployId(deploy) && isSiteName(site) ? { kind: 'site', site, deploy } : { kind: 'unknown' };
    }
    const site = custom.get(host);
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

  /** Whether the request carries the token, or none is needed. */
  function authorised(req: IncomingMessage): boolean {
    if (config.token === undefined || config.token === '') return true;
    const auth = req.headers.authorization ?? '';
    return sameToken(auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '', config.token);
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
    if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      info.route = 'GET /healthz';
      sendText(res, 200, 'ok\n', req.method === 'HEAD');
      return;
    }
    if (path === '/metrics' && req.method === 'GET') {
      info.route = 'GET /metrics';
      if (!authorised(req)) {
        sendError(res, 401, 'unauthorized', 'The metrics need the deploy token.');
        return;
      }
      const text = registry.text();
      res.writeHead(200, { 'Content-Type': METRICS_CONTENT_TYPE, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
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
    if (!authorised(req)) {
      sendError(res, 401, 'unauthorized', 'The deploy token is missing or wrong.');
      return;
    }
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
        sendJson(res, 200, await describeSite(await store.getSite(site)));
        return;
      }
      case 'GET deploys': {
        const live = (await store.getSite(site)).production;
        sendJson(res, 200, { deploys: (await store.listDeploys(site)).map((deploy) => describeDeploy(deploy, live)) });
        return;
      }
      case 'POST deploys': {
        const body = await readJsonBody(req, maxJsonBytes);
        const files = (body as { files?: unknown } | null)?.files;
        const production = (body as { production?: unknown } | null)?.production === true;
        const { deploy, missing } = await store.createDeploy(site, files, production);
        log({ msg: 'deploy started', site, deploy: deploy.id, files: deploy.fileCount, missing: missing.length, production });
        sendJson(res, 201, { deploy: describeDeploy(deploy, (await store.getSite(site)).production), missing });
        return;
      }
      case 'PUT deploys/:/files/:': {
        const [, id, , hash] = rest as [string, string, string, string];
        const limit = store.limits.maxFileBytes;
        if (Number(req.headers['content-length'] ?? NaN) > limit) throw new HostError(413, 'file-too-large', `Files can be at most ${limit} bytes.`);
        await store.putBlob(site, id, hash, req as AsyncIterable<Uint8Array>);
        res.writeHead(204);
        res.end();
        return;
      }
      case 'POST deploys/:/finish': {
        const deploy = await store.finishDeploy(site, rest[1]!);
        const live = (await store.getSite(site)).production;
        log({ msg: 'deploy ready', site, deploy: deploy.id, live: deploy.id === live });
        sendJson(res, 200, { deploy: describeDeploy(deploy, live) });
        return;
      }
      case 'POST production': {
        const body = await readJsonBody(req, maxJsonBytes);
        const id = (body as { deploy?: unknown } | null)?.deploy;
        if (!isDeployId(id)) throw new HostError(400, 'bad-request', 'Name the deploy to make live: { "deploy": "<id>" }.');
        const record = await store.setProduction(site, id);
        log({ msg: 'production changed', site, deploy: id });
        sendJson(res, 200, await describeSite(record));
        return;
      }
      default:
        // Not a route: any path could land here, so it gets no label of its own.
        info.route = 'api';
        sendError(res, 404, 'not-found', 'There is nothing here.');
    }
  }

  /** The file of `deploy` a URL path names: the file itself, or the folder's `index.html`. */
  function resolveFile(deploy: DeployRecord, segments: string[], trailingSlash: boolean): string | undefined {
    const has = (path: string) => Object.hasOwn(deploy.files, path);
    const joined = segments.join('/');
    if (segments.length === 0) return has('index.html') ? 'index.html' : undefined;
    if (!trailingSlash && has(joined)) return joined;
    return has(`${joined}/index.html`) ? `${joined}/index.html` : undefined;
  }

  async function serveFile(req: IncomingMessage, res: ServerResponse, deploy: DeployRecord, path: string, status: number): Promise<void> {
    const file = deploy.files[path]!;
    const etag = `"${file.sha256}"`;
    res.setHeader('Content-Type', contentTypeFor(path));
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
    let segments: string[];
    try {
      segments = rawPath.split('/').filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
    } catch {
      sendText(res, 400, 'Bad address.\n', head);
      return;
    }
    if (preview && segments.length === 1 && segments[0] === 'robots.txt') {
      sendText(res, 200, 'User-agent: *\nDisallow: /\n', head);
      return;
    }
    // Paths are only ever looked up in the deploy's file list, so "..", "%2F" and the like simply find nothing.
    const path = resolveFile(deploy, segments, rawPath.endsWith('/') && segments.length > 0);
    if (path !== undefined) {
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
        route: info.route, status, duration_ms: Math.round(seconds * 1e6) / 1e3,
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
