import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { migrateDocument } from '@portfolio-blog/document';
import { fetchAsset, loadAssets, publishSite, type PublishIssue, type PublishedAsset } from '@portfolio-blog/publisher';
import { writeSite } from './write.js';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const USAGE = `Usage: pb publish <document.json> --out <dir> [options]

Publishes a site document as static files.

Options:
  -o, --out <dir>        Folder to write the site to (required)
      --site-url <url>   Public address, e.g. https://example.com; adds sitemap.xml, robots.txt and feed.xml
      --base-path <path> Serve the site under a subpath, e.g. /blog (default: the path of --site-url)
      --lang <code>      Language of the pages (default: en)
      --bundle-assets    Copy the images from the asset pipeline into <dir>/assets instead of linking to it
                         (downloads only http(s) addresses, and warns about unexpected hosts)
      --asset-store <dir> Read those images from the pipeline's store folder instead of downloading them
                         (implies --bundle-assets)
  -h, --help             Show this help

Exit codes: 0 published, 1 the document could not be published (nothing is written), 2 bad usage.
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

/** Runs the CLI. Returns the exit code instead of exiting, so it can be tested. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        out: { type: 'string', short: 'o' },
        'site-url': { type: 'string' },
        'base-path': { type: 'string' },
        lang: { type: 'string' },
        'bundle-assets': { type: 'boolean' },
        'asset-store': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const [command, input, ...extra] = positionals;
  if (command !== 'publish') {
    io.stderr(`${command === undefined ? 'No command given.' : `Unknown command "${command}".`}\n\n${USAGE}`);
    return 2;
  }
  if (input === undefined || extra.length > 0) {
    io.stderr(`Expected exactly one document file.\n\n${USAGE}`);
    return 2;
  }
  if (values.out === undefined || values.out === '') {
    io.stderr(`Missing --out <dir>.\n\n${USAGE}`);
    return 2;
  }

  let text: string;
  try {
    text = await readFile(input, 'utf8');
  } catch (error) {
    io.stderr(`Cannot read ${input}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    io.stderr(`${input} is not valid JSON: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const doc = migrateDocument(data);
  if (!doc) {
    io.stderr(`${input} is not a valid site document (or is from an unsupported schema version).\n`);
    return 1;
  }

  const store = values['asset-store'];
  const bundleAssets = values['bundle-assets'] === true || store !== undefined;
  const result = publishSite(doc, {
    ...(bundleAssets ? { bundleAssets } : {}),
    ...(values.lang !== undefined ? { lang: values.lang } : {}),
    ...(values['site-url'] !== undefined ? { siteUrl: values['site-url'] } : {}),
    ...(values['base-path'] !== undefined ? { basePath: values['base-path'] } : {}),
  });
  for (const warning of result.warnings) io.stderr(issueLine('warning', warning));
  if (!result.ok) {
    for (const error of result.errors) io.stderr(issueLine('error', error));
    io.stderr('Nothing was written.\n');
    return 1;
  }

  // Images are gathered and checked before anything is written, so a missing one leaves the folder untouched.
  if (store === undefined) for (const warning of assetHostWarnings(result.assets)) io.stderr(`warning: ${warning}\n`);
  const load = store === undefined
    ? (asset: PublishedAsset) => fetchAsset(asset)
    : async (asset: PublishedAsset) => new Uint8Array(await readFile(join(store, 'files', asset.file)));
  const assets = await loadAssets(result.assets, load);
  if (assets.failures.length > 0) {
    for (const { asset, reason } of assets.failures) io.stderr(`error: image ${asset.file} (asset "${asset.assetId}"): ${reason}\n`);
    io.stderr(`${assets.failures.length} image file(s) could not be bundled. Nothing was written.\n`);
    return 1;
  }

  try {
    const summary = await writeSite(values.out, [...result.files, ...assets.files]);
    const removed = summary.removed > 0 ? `, removed ${summary.removed} stale` : '';
    const images = assets.files.length > 0 ? `, ${assets.files.length} image files` : '';
    io.stdout(`Published ${result.pages.length} page(s) to ${values.out} (${summary.written} files${images}${removed}).\n`);
    return 0;
  } catch (error) {
    io.stderr(`Cannot write to ${values.out}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
