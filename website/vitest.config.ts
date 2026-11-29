import { defineConfig } from 'vitest/config';

// Only for `pnpm run coverage` (see vitest.workspace.ts); `pnpm run test` runs each package's own config.
export default defineConfig({
  test: {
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
