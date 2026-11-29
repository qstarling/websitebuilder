import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solid()],
  server: {
    port: 5173,
  },
  build: {
    rollupOptions: {
      output: {
        // The layout solver (its Wasm inlined) is loaded on its own after the editor starts (see
        // canvas-state.ts); naming its chunk keeps it recognisable in the build output.
        manualChunks: (id) => (id.includes('/packages/layout/') ? 'layout-solver' : undefined),
      },
    },
  },
});
