import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The browser tests start Vite and Chromium.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
