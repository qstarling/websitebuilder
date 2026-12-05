/**
 * Coverage of the editor's own source from the browser tests, for `pnpm run coverage`: the components (.tsx) run
 * only in Chromium, where vitest's coverage cannot see them. When PB_BROWSER_COVERAGE names a directory, each
 * test's page records V8's JavaScript coverage (Chromium only); the test file merges what its pages ran and, after
 * its last test, converts it to Istanbul's format with the converter vitest's own v8 coverage uses, mapped back
 * through Vite's source maps, and writes it to that directory. scripts/coverage-merge.mjs adds it to vitest's
 * report. Without the variable every function here does nothing.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeScriptCovs, type ScriptCov } from '@bcoe/v8-coverage';
import convert from 'ast-v8-to-istanbul';
import type { Page } from 'playwright';
import { parseAstAsync } from 'vite';

const outDir = process.env.PB_BROWSER_COVERAGE;
const editorRoot = fileURLToPath(new URL('..', import.meta.url));

interface Script {
  source: string;
  covs: ScriptCov[];
}
/** What the pages ran of each editor source file, by its path under src/. */
const scripts = new Map<string, Script>();

/** Starts recording `page`'s coverage, before it loads anything. */
export async function startCoverage(page: Page): Promise<void> {
  if (outDir) await page.coverage.startJSCoverage({ resetOnNavigation: false });
}

/** Keeps what `page` ran of the editor's source; call it before the page closes. */
export async function takeCoverage(page: Page): Promise<void> {
  if (!outDir) return;
  for (const entry of await page.coverage.stopJSCoverage()) {
    const path = new URL(entry.url).pathname;
    // The editor's modules only: Vite serves them at /src/; dependencies and other packages come from elsewhere.
    if (!path.startsWith('/src/') || !entry.source || /\.test\.ts$/.test(path)) continue;
    const script = scripts.get(path) ?? { source: entry.source, covs: [] };
    // A module transformed differently (after an edit) cannot be merged with the first; none is, in a test run.
    if (script.source !== entry.source) continue;
    script.covs.push({ scriptId: entry.scriptId, url: path, functions: entry.functions });
    scripts.set(path, script);
  }
}

/** The source map Vite inlined into a module it served. */
function inlineMap(code: string, file: string) {
  const match = /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)\s*$/.exec(code);
  if (!match) return undefined;
  const map = JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf8')) as { version: number; sources: (string | null)[]; mappings: string; names: string[] };
  // The converter wants every source as a file URL; Vite writes them relative to the module, or as absolute paths.
  const base = pathToFileURL(file);
  map.sources = map.sources.map((source) => (source === null ? base.href : new URL(source, base).href));
  return map;
}

/**
 * Records that the test file `name` skipped, and why, as `<name>.skipped`: scripts/coverage-summary.mjs then does
 * not hold the editor to coverage floors that count what the file would have run, and says so.
 */
export async function markSkipped(name: string, reason: string): Promise<void> {
  if (!outDir) return;
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${name}.skipped`), JSON.stringify({ suite: name, package: 'apps/editor', reason }));
}

/** Converts what this test file's pages ran and writes it as `<name>.json`. */
export async function writeCoverage(name: string): Promise<void> {
  if (!outDir || scripts.size === 0) return;
  const coverage: Record<string, unknown> = {};
  for (const [path, script] of scripts) {
    const file = join(editorRoot, path.split('?')[0]!);
    const merged = mergeScriptCovs(script.covs);
    if (!merged) continue;
    const map = inlineMap(script.source, file);
    if (!map) continue;
    const result = await convert({
      code: script.source,
      ast: parseAstAsync(script.source),
      sourceMap: map,
      coverage: { url: pathToFileURL(file).href, functions: merged.functions },
    });
    Object.assign(coverage, result);
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${name}.json`), JSON.stringify(coverage));
}
