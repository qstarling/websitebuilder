// Coverage of source that runs only in a browser test's pages, for `pnpm run coverage`: the editor's components
// (.tsx), which run only in Chromium, and the puzzle runtime a published page loads. When PB_BROWSER_COVERAGE names a
// directory (vitest.coverage.config.ts sets it), each test's page records V8's JavaScript coverage (Chromium only);
// the test file merges what its pages ran and, after its last test, converts it to Istanbul's format with the
// converter vitest's own v8 coverage uses, mapped back through each script's inline source map, and writes it to that
// directory. scripts/coverage-merge.mjs adds it to vitest's report. Without the variable every function does nothing.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeScriptCovs } from '@bcoe/v8-coverage';
import convert from 'ast-v8-to-istanbul';
import { parseAstAsync } from 'vitest/node';

const outDir = process.env.PB_BROWSER_COVERAGE;

/** The source map inlined into a script; its sources are resolved against `file`, as file URLs. */
function inlineMap(code, file) {
  const match = /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)\s*$/.exec(code);
  if (!match) return undefined;
  const map = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
  const base = pathToFileURL(file);
  map.sources = map.sources.map((source) => (source === null ? base.href : new URL(source, base).href));
  return map;
}

/**
 * Coverage for the browser tests of package `name` (`apps/editor`). `file` says which scripts the pages load count:
 * the path its source map's sources are relative to, or null for a script that does not.
 */
export function browserCoverage({ package: name, file }) {
  /** What the pages ran of each counted script, by its URL's path. */
  const scripts = new Map();
  return {
    enabled: outDir !== undefined,

    /** Starts recording `page`'s coverage, before it loads anything. */
    async startCoverage(page) {
      if (outDir) await page.coverage.startJSCoverage({ resetOnNavigation: false });
    },

    /** Keeps what `page` ran of the counted scripts; call it before the page closes. */
    async takeCoverage(page) {
      if (!outDir) return;
      for (const entry of await page.coverage.stopJSCoverage()) {
        const url = new URL(entry.url);
        const path = entry.source ? file(url) : null;
        if (path === null) continue;
        const script = scripts.get(url.pathname) ?? { path, source: entry.source, covs: [] };
        // A script served differently (after an edit) cannot be merged with the first; none is, in a test run.
        if (script.source !== entry.source) continue;
        script.covs.push({ scriptId: entry.scriptId, url: url.pathname, functions: entry.functions });
        scripts.set(url.pathname, script);
      }
    },

    /**
     * Records that the test file `suite` skipped, and why, as `<suite>.skipped`: scripts/coverage-summary.mjs then does
     * not hold the package to coverage floors that count what the file would have run, and says so.
     */
    async markSkipped(suite, reason) {
      if (!outDir) return;
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, `${suite}.skipped`), JSON.stringify({ suite, package: name, reason }));
    },

    /** Converts what this test file's pages ran and writes it as `<suite>.json`. */
    async writeCoverage(suite) {
      if (!outDir || scripts.size === 0) return;
      const coverage = {};
      for (const script of scripts.values()) {
        const merged = mergeScriptCovs(script.covs);
        const map = merged && inlineMap(script.source, script.path);
        if (!map) continue;
        const result = await convert({
          code: script.source,
          ast: parseAstAsync(script.source),
          sourceMap: map,
          coverage: { url: pathToFileURL(script.path).href, functions: merged.functions },
        });
        Object.assign(coverage, result);
      }
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, `${suite}.json`), JSON.stringify(coverage));
    },
  };
}
