import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The browser test launches an engine and runs PBKDF2 in it; the perft tests walk a few hundred thousand positions.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
