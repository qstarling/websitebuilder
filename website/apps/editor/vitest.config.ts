import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The browser tests start Vite and Chromium, and the 3D ones draw in software WebGL, which on a CI runner takes up to
    // seconds a frame: a scene test there has taken 30 s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // What the browser tests poll for (a frame drawn, the markers it moves, an edit shown) can take several slow frames
    // there. A poll still only passes on the value it asks for, and failing it reports the last value it read; the test
    // timeout above leaves room for that report rather than cutting the poll short.
    expect: { poll: { timeout: 10_000 } },
  },
});
