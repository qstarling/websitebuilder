import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { migrateDocument } from '@portfolio-blog/document';
import { bundleAssets, publishSite, type PublishIssue } from '@portfolio-blog/publisher';
import { fileAssetLoader } from './assets.js';
import { writeSite } from './write.js';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const USAGE = `Usage: pb publish <document.json> --out <dir> [options]

Publishes a site document as static files.

Options:
  -o, --out <dir>        Folder to write the site to (required)
      --site-url <url>   Public address, e.g. https://example.com; adds sitemap.xml and robots.txt
      --lang <code>      Language of the pages (default: en)
      --assets <dir>     Folder that local image and model URLs are relative to
                         (default: the document's folder); they are copied to assets/
  -h, --help             Show this help

Exit codes: 0 published, 1 the document could not be published (nothing is written), 2 bad usage.
`;

const issueLine = (label: string, issue: PublishIssue) => `${label}: ${issue.message}\n`;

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
        lang: { type: 'string' },
        assets: { type: 'string' },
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

  const pages = publishSite(doc, {
    ...(values.lang !== undefined ? { lang: values.lang } : {}),
    ...(values['site-url'] !== undefined ? { siteUrl: values['site-url'] } : {}),
  });
  const assetDir = values.assets !== undefined && values.assets !== '' ? values.assets : dirname(input);
  const result = await bundleAssets(pages, fileAssetLoader(assetDir));
  for (const warning of result.warnings) io.stderr(issueLine('warning', warning));
  if (!result.ok) {
    for (const error of result.errors) io.stderr(issueLine('error', error));
    io.stderr('Nothing was written.\n');
    return 1;
  }

  try {
    const summary = await writeSite(values.out, result.files);
    const removed = summary.removed > 0 ? `, removed ${summary.removed} stale` : '';
    const assets = result.assets.length > 0 ? `, ${result.assets.length} asset(s)` : '';
    io.stdout(`Published ${result.pages.length} page(s)${assets} to ${values.out} (${summary.written} files${removed}).\n`);
    return 0;
  } catch (error) {
    io.stderr(`Cannot write to ${values.out}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
