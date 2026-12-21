import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The published-page tests launch a browser and run PBKDF2 in it for each unlock.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
