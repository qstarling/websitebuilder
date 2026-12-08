/**
 * Whether the model hides a hotspot, checked once the camera settles rather than every frame: one depth pass at
 * 256×256 and one read of its pixels, compared with each hotspot's depth from the crate. No raycasting.
 */
import { MeshDepthMaterial, NoBlending, RGBADepthPacking, WebGLRenderTarget, type Camera, type Scene, type WebGLRenderer } from 'three';
import type { CameraPose, ProjectedHotspot, Viewport } from '../interaction.js';

export const DEPTH_SIZE = 256;

/** A depth value three packed into RGBA bytes (`packDepthToRGBA` in its packing shader chunk), back in 0..1. */
export function unpackDepth(r: number, g: number, b: number, a: number): number {
  const down = 255 / 256;
  return (r / 255) * down + ((g / 255) * down) / 256 + ((b / 255) * down) / 65536 + a / 255 / 16777216;
}

/** Distance from the camera plane for a depth-buffer value (0 at near, 1 at far). */
export function linearDepth(depth: number, pose: Pick<CameraPose, 'projection' | 'near' | 'far'>): number {
  const { near, far } = pose;
  if (pose.projection === 'orthographic') return near + depth * (far - near);
  const ndc = depth * 2 - 1;
  return (2 * near * far) / (far + near - ndc * (far - near));
}

/**
 * The ids of the hotspots the model hides. `pixels` is the depth pass, bottom row first, as WebGL reads it. A hotspot
 * counts as hidden when even the furthest surface in the 3×3 pixels around it is nearer than it by more than
 * `tolerance` (in world units): it sits on the surface, so it must not hide itself.
 */
export function hiddenHotspots(
  pixels: Uint8Array,
  hotspots: readonly ProjectedHotspot[],
  viewport: Viewport,
  pose: Pick<CameraPose, 'projection' | 'near' | 'far'>,
  tolerance: number,
): Set<string> {
  const hidden = new Set<string>();
  for (const hotspot of hotspots) {
    if (!hotspot.inFrustum) continue;
    const px = Math.floor((hotspot.x / viewport.w) * DEPTH_SIZE);
    const py = Math.floor((1 - hotspot.y / viewport.h) * DEPTH_SIZE);
    let furthest = 0;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const x = Math.min(DEPTH_SIZE - 1, Math.max(0, px + dx));
        const y = Math.min(DEPTH_SIZE - 1, Math.max(0, py + dy));
        const i = (y * DEPTH_SIZE + x) * 4;
        furthest = Math.max(furthest, unpackDepth(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!));
      }
    }
    // Nothing drawn there reads as 0 (the cleared target): nothing in front.
    if (furthest === 0) continue;
    if (linearDepth(hotspot.depth, pose) - linearDepth(furthest, pose) > tolerance) hidden.add(hotspot.id);
  }
  return hidden;
}

/** The depth pass's target and material, made once per scene. */
export class DepthPass {
  readonly #target = new WebGLRenderTarget(DEPTH_SIZE, DEPTH_SIZE);
  readonly #material = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, blending: NoBlending });
  readonly #pixels = new Uint8Array(DEPTH_SIZE * DEPTH_SIZE * 4);

  /** Draws the scene's depth and reads it back. */
  read(renderer: WebGLRenderer, scene: Scene, camera: Camera): Uint8Array {
    const background = scene.background;
    scene.overrideMaterial = this.#material;
    scene.background = null;
    renderer.setRenderTarget(this.#target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(this.#target, 0, 0, DEPTH_SIZE, DEPTH_SIZE, this.#pixels);
    renderer.setRenderTarget(null);
    scene.overrideMaterial = null;
    scene.background = background;
    return this.#pixels;
  }

  dispose(): void {
    this.#target.dispose();
    this.#material.dispose();
  }
}
