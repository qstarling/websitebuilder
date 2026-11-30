import { describe, expect, it } from 'vitest';
import { ContextPool, LoadQueue, contextLimit } from './budget.js';
import type { DirectionalLight, PointLight } from 'three';
import { readSceneData } from './data.js';
import { sceneLights } from './lights.js';
import { HeldKeys, MIN_HOLD_MS, isContinuous, reducedMotionStep } from './held-keys.js';
import { DEPTH_SIZE, hiddenHotspots, linearDepth, unpackDepth } from './occlusion.js';

describe('scene data', () => {
  const figure = (data: unknown) => ({ querySelector: () => ({ textContent: JSON.stringify(data) }) }) as unknown as Element;
  const base = { version: 1, sceneId: 's', model: '/m.glb', wasm: '/w.wasm', controls: {}, camera: null, limits: null, keybindings: {} };
  const view = { azimuth: 0, polar: 90, distance: 4, target: [0, 0, 0] };

  it('keeps only the actions of the closed set, well formed', () => {
    const actions = [
      { type: 'frame' },
      { type: 'setView', view },
      { type: 'setView', view: { ...view, distance: 'far' } },
      { type: 'dispatch', name: 'spin' },
      { type: 'dispatch', name: 'Bad Name' },
      { type: 'eval', code: 'alert(1)' },
      { type: 'resetCamera', extra: true },
    ];
    const data = readSceneData(figure({ ...base, hotspots: actions.map((action, i) => ({ id: `h${i}`, position: [0, 0, 0], action })) }));
    expect(data!.hotspots.map((h) => h.action)).toEqual([
      { type: 'frame' },
      { type: 'setView', view },
      undefined,
      { type: 'dispatch', name: 'spin' },
      undefined,
      undefined,
      { type: 'resetCamera' },
    ]);
  });

  it('refuses data it cannot use', () => {
    expect(readSceneData(figure({ ...base, version: 2, hotspots: [] }))).toBeUndefined();
    expect(readSceneData(figure({ ...base, hotspots: [{ id: 'h', position: [0, 0] }] }))).toBeUndefined();
    expect(readSceneData({ querySelector: () => ({ textContent: '{' }) } as unknown as Element)).toBeUndefined();
  });
});

describe('scene lights', () => {
  it('keeps the default rig without lights, and replaces it with the author’s', () => {
    expect(sceneLights(null).map((light) => light.type)).toEqual(['HemisphereLight', 'DirectionalLight']);
    expect(sceneLights({ ambient: 0, directional: null, pointLights: [] })).toEqual([]);
    const lights = sceneLights({
      ambient: 0.5,
      directional: { intensity: 3, position: [0, 4, 0], direction: [0, -2, 0] },
      pointLights: [{ intensity: 20, position: [1, 2, 3] }],
    });
    expect(lights.map((light) => light.type)).toEqual(['AmbientLight', 'DirectionalLight', 'Object3D', 'PointLight']);
    const sun = lights[1] as DirectionalLight;
    expect(sun.target.position.toArray()).toEqual([0, 3, 0]);
    expect((lights[3] as PointLight).decay).toBe(2);
    expect(sceneLights({ ambient: 0, directional: { intensity: 1, position: [0, 0, 0], direction: [0, 0, 0] }, pointLights: [] })).toEqual([]);
  });
});

describe('load queue', () => {
  it('runs at most two loads at once, in order', async () => {
    const queue = new LoadQueue(2);
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const runs = [0, 1, 2, 3].map((i) => queue.run(() => {
      started.push(i);
      return new Promise<void>((resolve) => finish.push(resolve));
    }));
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1, 2]);
    finish[0]!();
    finish[2]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish[3]!();
    await Promise.all(runs);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it('lets the next load start after one fails', async () => {
    const queue = new LoadQueue(1);
    await expect(queue.run(() => Promise.reject(new Error('broken')))).rejects.toThrow('broken');
    await expect(queue.run(() => Promise.resolve('next'))).resolves.toBe('next');
  });
});

describe('context pool', () => {
  it('allows 4 contexts, or 2 on a device with 4 GB or less', () => {
    expect(contextLimit(undefined)).toBe(4);
    expect(contextLimit(8)).toBe(4);
    expect(contextLimit(4)).toBe(2);
    expect(contextLimit(0.5)).toBe(2);
  });

  it('evicts the scene seen longest ago', () => {
    const seen = new Map([['a', 10], ['b', Infinity], ['c', 5], ['d', 30]]);
    const evicted: string[] = [];
    const pool = new ContextPool<string>(3, (id) => seen.get(id) ?? 0, (id) => evicted.push(id));
    for (const id of ['a', 'b', 'c']) pool.acquire(id);
    expect(evicted).toEqual([]);
    pool.acquire('d');
    expect(evicted).toEqual(['c']);
    pool.acquire('d');
    expect(pool.size).toBe(3);
    pool.release('a');
    pool.acquire('c');
    expect(evicted).toEqual(['c']);
    expect(pool.size).toBe(3);
  });
});

describe('held keys', () => {
  it('holds a tapped key for the minimum time, then lets it go', () => {
    const held = new HeldKeys();
    held.press('ArrowLeft', 'orbitLeft', 1000);
    held.release('ArrowLeft');
    expect(held.active(1000 + MIN_HOLD_MS - 1)).toEqual(['orbitLeft']);
    expect(held.active(1000 + MIN_HOLD_MS)).toEqual([]);
  });

  it('keeps a held key until it is released, ignoring auto-repeat', () => {
    const held = new HeldKeys();
    held.press('Equal', 'zoomIn', 0);
    held.press('Equal', 'zoomIn', 500);
    held.press('ArrowUp', 'panUp', 10);
    expect(held.active(2000)).toEqual(['zoomIn', 'panUp']);
    held.release('Equal');
    expect(held.active(2000)).toEqual(['panUp']);
    held.clear();
    expect(held.active(2000)).toEqual([]);
  });

  it('moves one fixed step per press under reduced motion', () => {
    expect(reducedMotionStep('orbitLeft')).toEqual({ orbit: [-15, 0] });
    expect(reducedMotionStep('panUp')).toEqual({ pan: [0, 0.1] });
    expect(Math.exp(reducedMotionStep('zoomIn')!.zoom!)).toBeCloseTo(1.25);
    expect(reducedMotionStep('reset')).toBeNull();
    expect(isContinuous('reset')).toBe(false);
    expect(isContinuous('zoomOut')).toBe(true);
  });
});

/** three's `packDepthToRGBA`, as bytes, to check the unpacking against. */
function packDepth(v: number): [number, number, number, number] {
  if (v <= 0) return [0, 0, 0, 0];
  if (v >= 1) return [255, 255, 255, 255];
  const packUpscale = 256 / 255;
  const fract = (x: number) => x - Math.floor(x);
  let vuf = Math.floor(v * 16777216);
  const af = fract(v * 16777216);
  const bf = fract(vuf / 256);
  vuf = Math.floor(vuf / 256);
  const gf = fract(vuf / 256);
  vuf = Math.floor(vuf / 256);
  const channels = [vuf / 255, gf * packUpscale, bf * packUpscale, af];
  return channels.map((c) => Math.round(Math.min(1, c) * 255)) as [number, number, number, number];
}

describe('occlusion', () => {
  it('unpacks depth as three packs it', () => {
    for (const depth of [0.001, 0.25, 0.5, 0.73219, 0.9999]) {
      expect(unpackDepth(...packDepth(depth))).toBeCloseTo(depth, 4);
    }
  });

  it('linearises depth for both projections', () => {
    const near = 1;
    const far = 11;
    expect(linearDepth(0, { projection: 'perspective', near, far })).toBeCloseTo(near);
    expect(linearDepth(1, { projection: 'perspective', near, far })).toBeCloseTo(far);
    expect(linearDepth(0.5, { projection: 'orthographic', near, far })).toBeCloseTo(6);
  });

  it('hides a hotspot behind a nearer surface, and not one on the surface', () => {
    const pose = { projection: 'orthographic' as const, near: 0, far: 10 };
    const viewport = { w: 100, h: 100 };
    // A surface at depth 0.3 (3 units) everywhere except the right half, which is empty.
    const pixels = new Uint8Array(DEPTH_SIZE * DEPTH_SIZE * 4);
    const surface = packDepth(0.3);
    for (let y = 0; y < DEPTH_SIZE; y += 1) {
      for (let x = 0; x < DEPTH_SIZE / 2; x += 1) pixels.set(surface, (y * DEPTH_SIZE + x) * 4);
    }
    const at = (id: string, x: number, depth: number, inFrustum = true) => ({ id, x, y: 50, depth, inFrustum, facing: true });
    const hidden = hiddenHotspots(pixels, [at('behind', 20, 0.6), at('on', 20, 0.305), at('empty', 80, 0.6), at('away', 20, 0.9, false)], viewport, pose, 0.1);
    expect([...hidden]).toEqual(['behind']);
  });
});
