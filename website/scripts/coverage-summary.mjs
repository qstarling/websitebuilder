// Prints coverage/coverage-summary.json (written by `vitest run --coverage`) as a Markdown table with
// one row per package, so CI can put it in the job summary. Exits non-zero only if the report is missing.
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

console.log('| Package | Lines | Branches | Functions |');
console.log('| --- | ---: | ---: | ---: |');
for (const row of rows) console.log(`| ${row.join(' | ')} |`);
