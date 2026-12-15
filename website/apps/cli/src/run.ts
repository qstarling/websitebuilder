import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { migrateDocument } from '@portfolio-blog/document';
import {
  DEFAULT_HOST_URL,
  DeployError,
  deploySite,
  fetchAsset,
  getSiteInfo,
  isSiteName,
  listDeploys,
  loadAssets,
  needsSceneRuntime,
  normalizeHostUrl,
  publishSite,
  renewingToken,
  setProduction,
  type HostTarget,
  type PublishIssue,
  type PublishOptions,
  type PublishedAsset,
  type SiteFile,
} from '@portfolio-blog/publisher';
import { CredentialsError, readCredentials } from './credentials.js';
import { loginCommand, logoutCommand, whoamiCommand, type LoginDeps } from './login.js';
import { contentExport, contentImport } from './content/commands.js';
import { ContentError } from './content/files.js';
import { createPlatform, isPlainHttpElsewhere, requireSecureUrl, type DeployAccess } from './platform.js';
import { writeSite } from './write.js';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const USAGE = `Usage:
  pb publish <document.json> --out <dir> [options]   Write the site to a folder
  pb deploy <document.json> --site <name> [--prod]   Send the site to a host (pb-host) as a preview, or live
  pb deploys --site <name>                           List a site's deploys
  pb promote <deploy-id> --site <name>               Make a deploy live (promote a preview, or roll back)
  pb login [--api <url>]                             Sign in to an account server (pb-api) in the editor
  pb login --with-token [--api <url>]                Sign in with an API token read from standard input
  pb logout                                          Revoke the token and forget it
  pb whoami                                          Who the saved token acts for, and what it may do
  pb content export <document.json> --dir <dir>      Write the posts and projects to Markdown files in a folder
  pb content import <document.json> --dir <dir>      Read the folder's files back into the document

Publishing options (publish and deploy):
  -o, --out <dir>        Folder to write the site to (publish; required; content import: see below)
      --site-url <url>   Public address, e.g. https://example.com; adds sitemap.xml, robots.txt and feed.xml
                         (deploy: defaults to the site's address on the host)
      --base-path <path> Serve the site under a subpath, e.g. /blog (publish only; default: the path of --site-url)
      --lang <code>      Language of the pages (default: en)
      --bundle-assets    Copy the images from the asset pipeline into <dir>/assets instead of linking to it
                         (downloads only http(s) addresses, and warns about unexpected hosts; deploy always does)
      --asset-store <dir> Read those images from the pipeline's store folder instead of downloading them
                         (implies --bundle-assets)
      --link-assets      Deploy only: link the images on the asset pipeline instead of copying them

Hosting options (deploy, deploys, promote):
      --site <name>      The site on the host: lowercase letters, digits and single hyphens
      --host <url>       The host's deploy API (default: $PB_HOST_URL, or ${DEFAULT_HOST_URL})
      --prod             Deploy: make the deploy live once it is uploaded, not only a preview
  Signed in (pb login, or $PB_API_TOKEN with $PB_API_URL), each command gets a short-lived deploy token for the
  site from the account server, and deploys to the host it names (--host overrides it). Otherwise the host's own
  token is read from $PB_HOST_TOKEN. Tokens are never read from the command line.

Account options (login):
      --api <url>        The account server, e.g. https://builder.example.com (default: $PB_API_URL, or the saved one)
      --with-token       Read an API token from standard input instead of approving in the editor
  The token is kept in $XDG_CONFIG_HOME/pb/credentials.json (or ~/.config/pb/), readable only by you.

Content options (content export and import):
      --dir <dir>        The folder: posts/*.md and projects/*.md, one file per item, and .pb/, what was exported
      --force            Export: write beside files the folder does not know, and over files changed since export
  -o, --out <file>       Import: write the document there instead of over <document.json>
      --delete           Import: delete the items whose files were deleted from the folder
      --ignore-unknown   Import: drop front matter keys that are not fields of a post or project
      --dry-run          Import: show what would change, and write nothing
      --json             Import: print the changes, warnings and errors as JSON on stdout
  Each file is front matter (id, title, route, publishedAt, excerpt, tags, coverImage) and the Markdown body. A
  file without an id is matched by its route, or is a new item; import writes the id into it.

  -h, --help             Show this help

Exit codes: 0 done, 1 refused: the site could not be published or deployed, or the content not imported (nothing is
written or made live), 2 bad usage.
`;

const issueLine = (label: string, issue: PublishIssue) => `${label}: ${issue.message}\n`;

/** Private, link-local and unique-local addresses: reachable from this computer, but not a public asset pipeline. */
const PRIVATE_HOST =
  /^(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|\[(?:f[cd][0-9a-f]{0,2}|fe[89ab][0-9a-f]):[^\]]*\])(?::\d+)?$/i;

/**
 * Warnings about where `assets` would be downloaded from, before any request goes out. A document's images all
 * come from one asset pipeline, so files spread over several hosts, or served from a private network address,
 * suggest an imported document that points somewhere unexpected. Addresses that are not http(s) are refused
 * later, by `fetchAsset`.
 */
export function assetHostWarnings(assets: readonly PublishedAsset[]): string[] {
  const hosts = new Map<string, number>();
  for (const asset of assets) {
    let host: string;
    try {
      const url = new URL(asset.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      host = url.host;
    } catch {
      continue;
    }
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
  }
  const warnings: string[] = [];
  if (hosts.size > 1) {
    const list = [...hosts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([host, count]) => `${host} (${count})`);
    warnings.push(`the images come from ${hosts.size} hosts, not one asset pipeline: ${list.join(', ')}. Check that the document lists only addresses you expect.`);
  }
  for (const host of [...hosts.keys()].sort()) {
    if (PRIVATE_HOST.test(host)) warnings.push(`images are downloaded from ${host}, a private network address.`);
  }
  return warnings;
}

type Env = Record<string, string | undefined>;

const OPTIONS = {
  out: { type: 'string', short: 'o' },
  'site-url': { type: 'string' },
  'base-path': { type: 'string' },
  lang: { type: 'string' },
  'bundle-assets': { type: 'boolean' },
  'asset-store': { type: 'string' },
  'link-assets': { type: 'boolean' },
  site: { type: 'string' },
  host: { type: 'string' },
  prod: { type: 'boolean' },
  api: { type: 'string' },
  'with-token': { type: 'boolean' },
  dir: { type: 'string' },
  force: { type: 'boolean' },
  delete: { type: 'boolean' },
  'ignore-unknown': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ args: string[]; allowPositionals: true; options: typeof OPTIONS }>>['values'];

/** Options that only some commands take, so a misplaced one is reported rather than ignored. */
const ONLY_FOR: Record<string, readonly string[]> = {
  out: ['publish', 'content import'],
  'base-path': ['publish'],
  'bundle-assets': ['publish'],
  'link-assets': ['deploy'],
  'site-url': ['publish', 'deploy'],
  lang: ['publish', 'deploy'],
  'asset-store': ['publish', 'deploy'],
  site: ['deploy', 'deploys', 'promote'],
  host: ['deploy', 'deploys', 'promote'],
  prod: ['deploy'],
  api: ['login'],
  'with-token': ['login'],
  dir: ['content export', 'content import'],
  force: ['content export'],
  delete: ['content import'],
  'ignore-unknown': ['content import'],
  'dry-run': ['content import'],
  json: ['content import'],
};

const COMMANDS = ['publish', 'deploy', 'deploys', 'promote', 'login', 'logout', 'whoami', 'content'];

class UsageError extends Error {}

/** Runs the CLI. Returns the exit code instead of exiting, so it can be tested. */
export async function run(argv: readonly string[], io: Io, env: Env = process.env, deps: LoginDeps = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: OPTIONS });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const [command, ...args] = positionals;
  try {
    if (command === undefined) throw new UsageError('No command given.');
    if (!COMMANDS.includes(command)) throw new UsageError(`Unknown command "${command}".`);
    if (command === 'content' && args[0] !== 'export' && args[0] !== 'import') throw new UsageError('Expected "pb content export" or "pb content import".');
    const name = command === 'content' ? `content ${args[0]}` : command;
    for (const [option, commands] of Object.entries(ONLY_FOR)) {
      if (values[option as keyof Values] !== undefined && !commands.includes(name)) {
        throw new UsageError(`--${option} is not an option of "pb ${name}".`);
      }
    }
    switch (command) {
      case 'publish':
        return await publishCommand(args, values, io);
      case 'deploy':
        return await deployCommand(args, values, io, env, deps);
      case 'deploys':
        return await deploysCommand(args, values, io, env, deps);
      case 'promote':
        return await promoteCommand(args, values, io, env, deps);
      case 'content':
        return await contentCommand(args[0]!, args.slice(1), values, io);
    }
    if (args.length > 0) throw new UsageError(`"pb ${command}" takes no arguments.`);
    if (command === 'login') return await loginCommand({ ...(values.api !== undefined ? { api: values.api } : {}), withToken: values['with-token'] === true }, io, env, deps);
    return command === 'logout' ? await logoutCommand(io, env, deps) : await whoamiCommand(io, env, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof DeployError || error instanceof CredentialsError || error instanceof ContentError) {
      io.stderr(`error: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

function oneDocument(args: readonly string[]): string {
  if (args.length !== 1) throw new UsageError('Expected exactly one document file.');
  return args[0]!;
}

/**
 * Reads, publishes and gathers the images of a document: everything up to writing or sending the files. Prints
 * warnings and errors; returns null (after printing why) when the site cannot be published.
 */
async function buildSite(
  input: string,
  options: PublishOptions,
  store: string | undefined,
  io: Io,
): Promise<{ files: SiteFile[]; pages: number; images: number } | null> {
  let text: string;
  try {
    text = await readFile(input, 'utf8');
  } catch (error) {
    io.stderr(`Cannot read ${input}: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    io.stderr(`${input} is not valid JSON: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
  const doc = migrateDocument(data);
  if (!doc) {
    io.stderr(`${input} is not a valid site document (or is from an unsupported schema version).\n`);
    return null;
  }

  // The scene runtime embeds three.js and the Wasm: only a site with a 3D scene loads it.
  const sceneRuntime = needsSceneRuntime(doc) ? (await import('@portfolio-blog/scene-runtime/files')).sceneRuntimeFiles() : undefined;
  const result = publishSite(doc, sceneRuntime === undefined ? options : { ...options, sceneRuntime });
  for (const warning of result.warnings) io.stderr(issueLine('warning', warning));
  if (!result.ok) {
    for (const error of result.errors) io.stderr(issueLine('error', error));
    return null;
  }

  // Images are gathered and checked before anything is written, so a missing one leaves the folder untouched.
  if (store === undefined) for (const warning of assetHostWarnings(result.assets)) io.stderr(`warning: ${warning}\n`);
  const load = store === undefined
    ? (asset: PublishedAsset) => fetchAsset(asset)
    : async (asset: PublishedAsset) => new Uint8Array(await readFile(join(store, 'files', asset.file)));
  const assets = await loadAssets(result.assets, load);
  if (assets.failures.length > 0) {
    for (const { asset, reason } of assets.failures) io.stderr(`error: image ${asset.file} (asset "${asset.assetId}"): ${reason}\n`);
    io.stderr(`${assets.failures.length} image file(s) could not be bundled.\n`);
    return null;
  }
  return { files: [...result.files, ...assets.files], pages: result.pages.length, images: assets.files.length };
}

async function publishCommand(args: readonly string[], values: Values, io: Io): Promise<number> {
  const input = oneDocument(args);
  if (values.out === undefined || values.out === '') throw new UsageError('Missing --out <dir>.');
  const store = values['asset-store'];
  const bundleAssets = values['bundle-assets'] === true || store !== undefined;
  const site = await buildSite(input, {
    ...(bundleAssets ? { bundleAssets } : {}),
    ...(values.lang !== undefined ? { lang: values.lang } : {}),
    ...(values['site-url'] !== undefined ? { siteUrl: values['site-url'] } : {}),
    ...(values['base-path'] !== undefined ? { basePath: values['base-path'] } : {}),
  }, store, io);
  if (!site) {
    io.stderr('Nothing was written.\n');
    return 1;
  }
  try {
    const summary = await writeSite(values.out, site.files);
    const removed = summary.removed > 0 ? `, removed ${summary.removed} stale` : '';
    const images = site.images > 0 ? `, ${site.images} image files` : '';
    io.stdout(`Published ${site.pages} page(s) to ${values.out} (${summary.written} files${images}${removed}).\n`);
    return 0;
  } catch (error) {
    io.stderr(`Cannot write to ${values.out}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * The host and site that deploy, deploys and promote talk to. Signed in to an account server, the token is a deploy
 * token for the site with `access`, from pb-api, and the host is the one pb-api names (unless --host is given);
 * otherwise the host's own token, $PB_HOST_TOKEN.
 */
async function hosting(values: Values, env: Env, access: DeployAccess, io: Io, deps: LoginDeps): Promise<{ target: HostTarget; site: string }> {
  const site = values.site;
  if (site === undefined || site === '') throw new UsageError('Missing --site <name>.');
  if (!isSiteName(site)) throw new UsageError(`${JSON.stringify(site)} is not a valid site name: use 1 to 49 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.`);
  const hostUrl = (raw: string) => {
    const url = normalizeHostUrl(raw);
    if (url === null) throw new UsageError(`${JSON.stringify(raw)} is not an http(s) address of a host.`);
    return url;
  };
  // A deploy token goes only to https (or this machine); --host is checked before one is asked for.
  const secureHostUrl = (raw: string) => requireSecureUrl(hostUrl(raw), 'The host');
  const pinned = values.host !== undefined ? hostUrl(values.host) : undefined;
  const credentials = await readCredentials(env);
  if (credentials !== null) {
    if (pinned !== undefined) secureHostUrl(pinned);
    const platform = createPlatform(credentials.apiUrl, deps.fetch);
    const issue = () => platform.deployToken(credentials.token, site, access);
    const first = await issue();
    const url = secureHostUrl(pinned ?? first.hostUrl);
    // One token serves every request of the command, until the host says it has expired.
    const token = renewingToken(first.token, async () => (await issue()).token);
    return { target: { url, token }, site };
  }
  const url = hostUrl(pinned ?? env.PB_HOST_URL ?? DEFAULT_HOST_URL);
  const token = env.PB_HOST_TOKEN?.trim();
  if (token && isPlainHttpElsewhere(url)) {
    io.stderr(`warning: sending PB_HOST_TOKEN over plain http to ${new URL(url).host}\n`);
  }
  return { target: { url, ...(token ? { token } : {}) }, site };
}

function contentCommand(subcommand: string, args: readonly string[], values: Values, io: Io): Promise<number> {
  const document = oneDocument(args);
  const dir = values.dir;
  if (dir === undefined || dir === '') throw new UsageError('Missing --dir <dir>.');
  if (subcommand === 'export') return contentExport(document, { dir, force: values.force === true }, io);
  return contentImport(document, {
    dir,
    ...(values.out !== undefined ? { out: values.out } : {}),
    delete: values.delete === true,
    ignoreUnknown: values['ignore-unknown'] === true,
    dryRun: values['dry-run'] === true,
    json: values.json === true,
  }, io);
}

async function deployCommand(args: readonly string[], values: Values, io: Io, env: Env, deps: LoginDeps): Promise<number> {
  const input = oneDocument(args);
  if (values['link-assets'] && values['asset-store'] !== undefined) throw new UsageError('--link-assets and --asset-store cannot be used together.');
  const { target, site } = await hosting(values, env, values.prod === true ? 'production' : 'deploy', io, deps);

  const info = await getSiteInfo(target, site);
  // The host serves every site and preview at the root of its own address, so links must not carry a base path.
  const siteUrl = values['site-url'] ?? info.productionUrl;
  let path = '/';
  try {
    path = new URL(siteUrl).pathname;
  } catch {
    // publishSite reports a bad address.
  }
  if (path !== '/' && path !== '') {
    io.stderr(`error: the host serves sites at the root of their address, so --site-url cannot have a path (${siteUrl}).\nNothing was deployed.\n`);
    return 1;
  }
  const store = values['asset-store'];
  const built = await buildSite(input, {
    ...(values['link-assets'] ? {} : { bundleAssets: true }),
    ...(values.lang !== undefined ? { lang: values.lang } : {}),
    siteUrl,
  }, store, io);
  if (!built) {
    io.stderr('Nothing was deployed.\n');
    return 1;
  }
  let uploaded = 0;
  const deploy = await deploySite(target, built.files, {
    site,
    production: values.prod === true,
    onProgress: (done) => {
      uploaded = done;
    },
  });
  io.stdout(
    `Deployed ${built.pages} page(s) to ${site} as ${deploy.id} (${deploy.fileCount} files, ${uploaded} uploaded).\n` +
      `Preview: ${deploy.previewUrl}\n` +
      (deploy.production ? `Live at: ${info.productionUrl}\n` : `Make it live with: pb promote ${deploy.id} --site ${site}\n`),
  );
  return 0;
}

async function deploysCommand(args: readonly string[], values: Values, io: Io, env: Env, deps: LoginDeps): Promise<number> {
  if (args.length > 0) throw new UsageError('"pb deploys" takes no arguments besides --site.');
  // Listing only reads: a read-only token.
  const { target, site } = await hosting(values, env, 'read', io, deps);
  const deploys = await listDeploys(target, site);
  if (deploys.length === 0) {
    io.stdout(`${site} has no deploys yet.\n`);
    return 0;
  }
  for (const deploy of deploys) {
    const state = deploy.production ? 'live   ' : deploy.status === 'ready' ? 'preview' : 'pending';
    io.stdout(`${deploy.id}  ${deploy.createdAt}  ${state}  ${deploy.previewUrl}\n`);
  }
  return 0;
}

async function promoteCommand(args: readonly string[], values: Values, io: Io, env: Env, deps: LoginDeps): Promise<number> {
  if (args.length !== 1) throw new UsageError('Expected exactly one deploy id.');
  const { target, site } = await hosting(values, env, 'production', io, deps);
  const info = await setProduction(target, site, args[0]!);
  io.stdout(`${site} now serves ${info.production?.id ?? args[0]} at ${info.productionUrl}\n`);
  return 0;
}
