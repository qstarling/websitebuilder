import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The browser parity check launches Chromium.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
