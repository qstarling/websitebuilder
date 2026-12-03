import { defineConfig } from 'vitest/config';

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
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: 'coverage',
    },
  },
});
