// Prints coverage/coverage-summary.json (written by scripts/coverage-merge.mjs) as a Markdown table with one row
// per package, so CI can put it in the job summary. With --check it also fails if a package is below its floor in
// scripts/coverage-floors.json: each floor is what was measured, less a point or two (browser tests take slightly
// different paths from run to run), so coverage can only go up. Raise a floor when coverage rises.
import { readFileSync } from 'node:fs';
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

const pct = ({ total, covered }) => (total === 0 ? '100.0%' : `${((covered / total) * 100).toFixed(1)}%`);
const rows = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, totals]) => [name, ...METRICS.map((m) => pct(totals[m]))]);
rows.push(['**all**', ...METRICS.map((metric) => pct(summary.total[metric]))]);

const floors = JSON.parse(readFileSync(new URL('coverage-floors.json', import.meta.url), 'utf8'));
const below = [];
if (process.argv.includes('--check')) {
  for (const [name, metrics] of Object.entries(floors)) {
    const totals = packages.get(name);
    if (!totals) {
      below.push(`${name} has no coverage at all`);
      continue;
    }
    for (const [metric, floor] of Object.entries(metrics)) {
      const { total, covered } = totals[metric];
      const value = total === 0 ? 100 : (covered / total) * 100;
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
