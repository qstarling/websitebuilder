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
        // canvas-state.ts), and the vector geometry's Wasm only when a vector is edited; naming
        // their chunks keeps them recognisable in the build output.
        manualChunks(id) {
          if (!id.includes('/packages/layout/')) return undefined;
          return /\/(vector-geometry|generated\/vector-wasm)\./.test(id) ? 'vector-geometry' : 'layout-solver';
        },
      },
    },
  },
});
