import { wasmBytes } from '@portfolio-blog/layout/bridge';
import { OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { loadEditorSceneInteractionSync } from './editor.js';
import { SCENE_WASM_BASE64 } from './generated/scene-interaction-wasm.js';
import { SCENE_ACTIONS, SceneInteraction, WasmJsonError, type CameraPose, type CameraState, type HotspotPoint, type Viewport } from './index.js';

const scene = loadEditorSceneInteractionSync();
const bounds = { min: [-1, -0.5, -2], max: [2, 1.5, 1] } as CameraState['bounds'];
const viewport: Viewport = { w: 640, h: 360 };

/** three's camera for a pose, set up as the viewer does it. */
function threeCamera(pose: CameraPose): PerspectiveCamera | OrthographicCamera {
  const aspect = viewport.w / viewport.h;
  const camera = pose.projection === 'perspective'
    ? new PerspectiveCamera(pose.fov, aspect, pose.near, pose.far)
    : new OrthographicCamera(-pose.height / 2 * aspect, pose.height / 2 * aspect, pose.height / 2, -pose.height / 2, pose.near, pose.far);
  camera.position.fromArray(pose.position);
  camera.up.fromArray(pose.up);
  camera.lookAt(...pose.target);
  camera.zoom = pose.zoom;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  return camera;
}

const points: HotspotPoint[] = [
  { id: 'a', position: [0, 0, 0] },
  { id: 'b', position: [1.5, 1, -1] },
  { id: 'c', position: [-1, -0.5, 1] },
  { id: 'd', position: [0.3, 1.2, 0.8] },
];

describe('scene interaction', () => {
  it.each(['perspective', 'orthographic'] as const)('projects hotspots where three does (%s)', (type) => {
    let state = scene.init({ camera: { type, fov: 40 }, limits: null, bounds, viewport });
    for (const orbit of [[0, 0], [35, -20], [-120, 40]] as [number, number][]) {
      const frame = scene.step({ state, input: { orbit, zoom: 0.3 }, dt: 0, options: { damping: 0, reducedMotion: false, autoRotate: false, autoRotateSpeed: 0 }, viewport, hotspots: points });
      state = frame.state;
      const camera = threeCamera(frame.camera);
      for (const projected of frame.hotspots) {
        const ndc = new Vector3(...points.find((p) => p.id === projected.id)!.position).project(camera);
        expect(projected.x).toBeCloseTo((ndc.x + 1) / 2 * viewport.w, 6);
        expect(projected.y).toBeCloseTo((1 - ndc.y) / 2 * viewport.h, 6);
        expect(projected.depth).toBeCloseTo((ndc.z + 1) / 2, 6);
      }
    }
  });

  it('answers every op through the bridge', () => {
    const state = scene.init({ bounds, viewport });
    expect(scene.resolveKey({ code: 'ArrowLeft', shift: false, alt: false, ctrl: false, meta: false })).toEqual({ action: 'orbitLeft', preventDefault: true });
    expect(scene.resolveKey({ code: 'Tab', shift: false, alt: false, ctrl: false, meta: false })).toEqual({ action: null, preventDefault: false });
    expect(scene.frameHotspot(state, [2, 0, 0], [1, 0, 0]).azimuth).toBeCloseTo(90);
    expect(scene.readingOrder(state, viewport, [{ id: 'low', position: [0, -0.4, 0] }, { id: 'high', position: [0, 1, 0] }])).toEqual(['high', 'low']);
    expect(scene.validateLimits({ minPolar: 90, maxPolar: 10 })).toEqual([{ path: 'maxPolar', message: 'must not be less than minPolar (10 < 90).' }]);
    expect(() => scene.step({ state, dt: -1, viewport })).toThrow(WasmJsonError);
  });

  it('names the same actions as the crate (which a crate test checks against the schema)', () => {
    for (const action of SCENE_ACTIONS) {
      const resolved = scene.resolveKey({ code: 'KeyQ', shift: false, alt: false, ctrl: false, meta: false, keybindings: { KeyQ: action } });
      expect(resolved.action).toBe(action);
    }
    expect(() => scene.resolveKey({ code: 'KeyQ', shift: false, alt: false, ctrl: false, meta: false, keybindings: { KeyQ: 'fly' } })).toThrow(WasmJsonError);
  });

  it('refuses a module that speaks another protocol, and recovers from a crash', () => {
    const reply = (text: string) => {
      const memory = new WebAssembly.Memory({ initial: 1 });
      const bytes = new TextEncoder().encode(text);
      return {
        exports: {
          memory,
          pb_alloc: () => 0,
          pb_invoke: () => {
            new Uint8Array(memory.buffer, 1024, bytes.length).set(bytes);
            return bytes.length;
          },
          pb_output_ptr: () => 1024,
        },
      } as unknown as WebAssembly.Instance;
    };
    expect(() => new SceneInteraction(reply('{"ok":true,"value":{"protocol":2}}'), () => undefined)).toThrow(/speaks protocol 2/);

    // A real instance whose next call traps once; the call after it runs on a fresh instance.
    const module = new WebAssembly.Module(wasmBytes(SCENE_WASM_BASE64));
    const real = new WebAssembly.Instance(module).exports as Record<string, unknown>;
    const invoke = real.pb_invoke as (ptr: number, len: number) => number;
    let trap = false;
    const flaky = {
      exports: {
        ...real,
        pb_invoke: (ptr: number, len: number) => {
          if (!trap) return invoke(ptr, len);
          trap = false;
          throw new WebAssembly.RuntimeError('unreachable');
        },
      },
    } as unknown as WebAssembly.Instance;
    let made = 0;
    const recovering = new SceneInteraction(flaky, () => {
      made += 1;
      return new WebAssembly.Instance(module);
    });
    trap = true;
    expect(() => recovering.init({ bounds, viewport })).toThrow(/scene interaction crashed/);
    expect(made).toBe(1);
    expect(recovering.init({ bounds, viewport }).radius).toBeGreaterThan(0);
  });

  // The whole round trip a frame makes: JSON out, the step in Wasm, JSON back. Measured in CPU time, so a busy
  // machine running other work does not count against it; the best of five runs leaves out warm-up and GC.
  // The budget is 0.2 ms. CI asserts ten times that, since shared runners vary, and logs the number; run with
  // SCENE_BENCH=1 to hold it to the budget itself.
  it('steps a frame with 32 hotspots within its budget', () => {
    const cpuMs = () => {
      const { user, system } = process.cpuUsage();
      return (user + system) / 1000;
    };
    const hotspots: HotspotPoint[] = Array.from({ length: 32 }, (_, i) => ({ id: `h${i}`, position: [Math.sin(i), Math.cos(i), i / 32], normal: [0, 1, 0] }));
    let state = scene.init({ bounds, viewport });
    const options = { damping: 0.5, reducedMotion: false, autoRotate: true, autoRotateSpeed: 20 };
    const run = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        state = scene.step({ state, input: { orbit: [1, 0.5] }, heldActions: ['zoomIn'], dt: 1 / 60, options, viewport, hotspots }).state;
      }
    };
    run(200);
    const times: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const start = cpuMs();
      run(500);
      times.push((cpuMs() - start) / 500);
    }
    const best = Math.min(...times);
    console.log(`sceneStep with 32 hotspots: ${(best * 1000).toFixed(1)} µs of CPU per frame (best of 5 runs of 500).`);
    expect(best).toBeLessThan(process.env.SCENE_BENCH === '1' ? 0.2 : 2);
  });
});
