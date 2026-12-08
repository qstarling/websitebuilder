import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';

/** Where the development server sends /api: pb-api's default address, or PB_API_URL. */
const apiTarget = process.env.PB_API_URL ?? 'http://127.0.0.1:8791';

/**
 * Writes `<meta name="pb-api">`, which tells the editor it has an account server (src/api/endpoint.ts). Without it
 * the editor is local-only and asks no server anything. pb-api writes its own when it serves the editor; this
 * covers the rest: the development server when PB_API_URL names a pb-api to proxy to, and a build for an editor
 * served behind a reverse proxy beside pb-api (`PB_API_PATH=/api/v1 pnpm build`).
 */
function apiMeta(): Plugin {
  let path: string | undefined;
  return {
    name: 'pb-api-meta',
    configResolved(config) {
      path = config.command === 'serve' ? (process.env.PB_API_URL ? '/api/v1' : undefined) : process.env.PB_API_PATH;
      // The editor ignores anything but a path on its own origin, so a build that names another is a mistake.
      if (path !== undefined && (!path.startsWith('/') || path.startsWith('//'))) {
        throw new Error(`PB_API_PATH must be a path on the editor's own origin, such as /api/v1; got ${path}`);
      }
    },
    transformIndexHtml: () => (path === undefined ? [] : [{ tag: 'meta', attrs: { name: 'pb-api', content: path }, injectTo: 'head-prepend' }]),
  };
}

export default defineConfig({
  plugins: [solid(), apiMeta()],
  server: {
    port: 5173,
    // pb-api sees the editor's own Host and Origin, which it must allow: `pb-api serve -dev -allow-origin
    // http://localhost:5173`. Its passkeys are bound to localhost, so open the editor at localhost, not 127.0.0.1.
    proxy: { '/api': { target: apiTarget, changeOrigin: false } },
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
