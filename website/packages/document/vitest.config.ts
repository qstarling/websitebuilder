import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    include: ['src/**/*.{test,spec}.{js,ts}'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Run tests against schema-ts source so they don't need a prior build.
      '@portfolio-blog/schema-ts': path.resolve(__dirname, '../schema-ts/src/index.ts'),
    },
  },
});
