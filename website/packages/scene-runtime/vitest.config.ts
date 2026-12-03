import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // The published-page tests launch Chromium and render WebGL in software.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // As in the editor (apps/editor/vitest.config.ts): what the browser tests poll for comes from the page's next
    // frames, which software WebGL on a CI runner draws seconds apart. A poll still passes only on the value it asks
    // for, and failing reports the last value it read, well inside the test timeout above.
    expect: { poll: { timeout: 10_000 } },
  },
});
