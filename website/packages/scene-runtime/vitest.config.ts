import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // The published-page tests launch Chromium and render WebGL in software.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
