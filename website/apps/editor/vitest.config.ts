import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The browser tests start Vite and Chromium.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // A poll waits for what the browser does next, which a busy machine (or a coverage run, every test file at
    // once) slows far past the default second; a pass still returns as soon as the value is right.
    expect: { poll: { timeout: 10_000 } },
  },
});
