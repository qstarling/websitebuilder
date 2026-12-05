// Prints coverage/coverage-summary.json (written by scripts/coverage-merge.mjs) as a Markdown table with one row
// per package, so CI can put it in the job summary. With --check it also fails if a package is below its floor in
// scripts/coverage-floors.json: each floor is what was measured, less a point or two (browser tests take slightly
// different paths from run to run), so coverage can only go up. Raise a floor when coverage rises.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const summary = JSON.parse(readFileSync(new URL('../coverage/coverage-summary.json', import.meta.url), 'utf8'));
const METRICS = ['lines', 'branches', 'functions'];

const packages = new Map();
for (const [file, metrics] of Object.entries(summary)) {
  if (file === 'total') continue;
  // `packages/renderer/src/css.ts` belongs to `packages/renderer`.
  const name = relative(root, file).split('/').slice(0, 2).join('/');
  const totals = packages.get(name) ?? Object.fromEntries(METRICS.map((metric) => [metric, { total: 0, covered: 0 }]));
  for (const metric of METRICS) {
    totals[metric].total += metrics[metric].total;
    totals[metric].covered += metrics[metric].covered;
  }
  packages.set(name, totals);
}

const percent = ({ total, covered }) => (total === 0 ? 100 : (covered / total) * 100);
const pct = (totals) => `${percent(totals).toFixed(1)}%`;
const rows = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, totals]) => [name, ...METRICS.map((m) => pct(totals[m]))]);
rows.push(['**all**', ...METRICS.map((metric) => pct(summary.total[metric]))]);

const floors = JSON.parse(readFileSync(new URL('coverage-floors.json', import.meta.url), 'utf8'));

// A browser test that could not run here (the editor's account test, without Go to build pb-api) leaves a
// `<suite>.skipped` file in coverage/browser naming its package and why (apps/editor/test/browser-coverage.ts).
// Its package's floors count what that test runs, so they are not enforced, and a notice says so, unless
// PB_REQUIRE_GO=1 (as in CI), where the test fails instead of skipping.
const browserDir = new URL('../coverage/browser/', import.meta.url);
const skipped = existsSync(browserDir)
  ? readdirSync(browserDir).filter((name) => name.endsWith('.skipped')).map((name) => JSON.parse(readFileSync(new URL(name, browserDir), 'utf8')))
  : [];
const unenforced = new Set(process.env.PB_REQUIRE_GO === '1' ? [] : skipped.map((skip) => skip.package));
for (const skip of skipped) {
  console.warn(`NOTICE: ${skip.suite} was skipped (${skip.reason})${unenforced.has(skip.package) ? `, so ${skip.package}'s coverage floors are not enforced` : ''}.`);
}

const below = [];
if (process.argv.includes('--check')) {
  for (const [name, metrics] of Object.entries(floors)) {
    if (unenforced.has(name)) continue;
    const totals = packages.get(name);
    if (!totals) {
      below.push(`${name} has no coverage at all`);
      continue;
    }
    for (const [metric, floor] of Object.entries(metrics)) {
      const value = percent(totals[metric]);
      if (value < floor) below.push(`${name}: ${metric} ${value.toFixed(1)}% is below its floor of ${floor}%`);
    }
  }
}

console.log('| Package | Lines | Branches | Functions |');
console.log('| --- | ---: | ---: | ---: |');
for (const row of rows) console.log(`| ${row.join(' | ')} |`);
if (below.length > 0) {
  console.error(`\nCoverage fell below its floor (scripts/coverage-floors.json):\n- ${below.join('\n- ')}`);
  process.exitCode = 1;
}
