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
        // their chunks keeps them recognisable in the build output. So does three.js with the scene runtime's editor
        // entry, which only the 3D view of a scene loads (see scene-state.ts); the scene module's Wasm is not in it,
        // but an asset of its own (assets/scene-interaction-<hash>.wasm), which that entry fetches and compiles as it
        // streams in.
        manualChunks(id) {
          if (/\/node_modules\/(?:\.pnpm\/three@[^/]+\/node_modules\/)?three\/|\/packages\/scene-runtime\/dist\/(?:editor|viewer\/lights)\./.test(id)) return 'scene-3d';
          if (!id.includes('/packages/layout/')) return undefined;
          return /\/(vector-geometry|generated\/vector-wasm)\./.test(id) ? 'vector-geometry' : 'layout-solver';
        },
      },
    },
  },
});
