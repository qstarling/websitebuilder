import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // The published-page tests launch Chromium and render WebGL in software.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // A poll waits for what the browser does next, which a busy machine (or a coverage run, every test file at
    // once) slows far past the default second; a pass still returns as soon as the value is right.
    expect: { poll: { timeout: 10_000 } },
  },
});
