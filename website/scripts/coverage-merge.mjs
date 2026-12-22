// Adds the browser tests' coverage of the editor and the puzzle runtime (written to coverage/browser/ by
// scripts/browser-coverage.mjs) to vitest's (coverage/coverage-final.json), and writes the reports again from the sum:
// the text summary, coverage-summary.json (for scripts/coverage-summary.mjs), coverage-final.json and the HTML report.
//
// Both were converted from V8's coverage by the same converter (ast-v8-to-istanbul, which vitest's v8 coverage
// uses), so a module both ran has the same statements, branches and functions in both, and Istanbul adds their
// counts by location. A file vitest did not run takes the browser's count instead: the editor's components (.tsx),
// which vitest counts, unrun, from a transform without Solid's JSX compiler, and the runtime a published page loads.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import libCoverage from 'istanbul-lib-coverage';
import libReport from 'istanbul-lib-report';
import reports from 'istanbul-reports';

const root = new URL('..', import.meta.url).pathname;
const dir = join(root, 'coverage');
const browserDir = join(dir, 'browser');

const unit = libCoverage.createCoverageMap(JSON.parse(readFileSync(join(dir, 'coverage-final.json'), 'utf8')));

// The same files as vitest.coverage.config.ts counts.
const counted = (file) => {
  const path = relative(root, file);
  return /^(apps\/editor|packages\/puzzle-runtime)\/src\/.*\.tsx?$/.test(path) && !/\.test\.ts$|\/test\/|\/generated\/|test-documents\.ts$/.test(path);
};
const ran = (fileCoverage) => Object.values(fileCoverage.s).some((count) => count > 0);

const browser = libCoverage.createCoverageMap({});
const inputs = existsSync(browserDir) ? readdirSync(browserDir).filter((name) => name.endsWith('.json')) : [];
for (const name of inputs) browser.merge(JSON.parse(readFileSync(join(browserDir, name), 'utf8')));
if (inputs.length === 0) console.warn('coverage-merge: no browser coverage in coverage/browser; the editor and the puzzle runtime are counted from their unit tests only.');

for (const file of browser.files().filter(counted)) {
  const fromBrowser = browser.fileCoverageFor(file);
  if (unit.files().includes(file) && ran(unit.fileCoverageFor(file))) {
    unit.fileCoverageFor(file).merge(fromBrowser);
  } else {
    // addFileCoverage would merge with vitest's unrun count of the file; this replaces it.
    unit.filter((other) => other !== file);
    unit.addFileCoverage(fromBrowser);
  }
}

const context = libReport.createContext({ dir, coverageMap: unit });
for (const reporter of ['text-summary', 'json-summary', 'json', 'html']) reports.create(reporter).execute(context);
console.log(`coverage-merge: added the browser coverage of ${inputs.length} test files (${inputs.join(', ')}).`);
