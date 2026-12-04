import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The editor's browser tests record what their pages run here (see apps/editor/test/browser-coverage.ts), and
// scripts/coverage-merge.mjs adds it to this run's report. Set before vitest starts the test processes, which
// inherit it.
process.env.PB_BROWSER_COVERAGE = fileURLToPath(new URL('coverage/browser', import.meta.url));

// Only for `pnpm run coverage`, which runs every package's tests in one run so the report covers the whole repo
// at once. Each package keeps its own vitest config (or the defaults), as `pnpm run test` runs it; this file has a
// name of its own so that a package without a config does not pick it up.
export default defineConfig({
  test: {
    projects: ['packages/*', 'apps/*'],
    coverage: {
      provider: 'v8',
      // Source only: packages import each other's built `dist/`, which would otherwise be counted twice.
      include: ['packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.ts', '**/test/**', '**/generated/**', '**/test-documents.ts'],
      // coverage-merge.mjs reads coverage-final.json and writes every report again with the browser's coverage.
      reporter: ['json'],
      reportsDirectory: 'coverage',
    },
  },
});
