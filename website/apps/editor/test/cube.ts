/** The 2×2×2 cube the published-scene tests load, centred on the origin, as the asset server would serve it. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AssetRef } from '@portfolio-blog/document';

export const ASSET_SERVER = 'http://127.0.0.1:8787';
export const CUBE = readFileSync(fileURLToPath(new URL('../../../packages/scene-runtime/test/fixtures/cube.glb', import.meta.url)));
const CUBE_SHA = createHash('sha256').update(CUBE).digest('hex');
export const CUBE_FILE = `cube.${CUBE_SHA.slice(0, 12)}.glb`;
export const CUBE_ASSET: AssetRef = {
  id: `mdl-${CUBE_SHA.slice(0, 16)}`,
  type: 'model',
  url: `${ASSET_SERVER}/files/${CUBE_FILE}`,
  hash: `sha256:${CUBE_SHA}`,
  mimeType: 'model/gltf-binary',
  model: {
    file: CUBE_FILE, bytes: CUBE.length, sha256: CUBE_SHA, triangles: 12, vertices: 24, textures: 0,
    bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, extensions: [],
  },
  metadata: { originalName: 'cube.glb' },
};
