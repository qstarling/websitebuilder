/**
 * The scene-interaction module (crates/scene-interaction) behind a typed API. It keeps no state: the caller holds a
 * {@link CameraState} and passes it to every call. Angles are degrees, in three's `Spherical` convention (azimuth from
 * +Z toward +X about +Y, polar from +Y).
 */
import { WasmJson } from '@portfolio-blog/layout/bridge';

export { WasmJsonError } from '@portfolio-blog/layout/bridge';

/** The JSON protocol version this wrapper speaks (`PROTOCOL_VERSION` in crates/scene-interaction/src/api.rs). */
export const PROTOCOL = 1;

export type Vec3 = [number, number, number];

/** Every action a key can be bound to (`Action::ALL` in crates/scene-interaction/src/keys.rs). */
export const SCENE_ACTIONS = [
  'orbitLeft',
  'orbitRight',
  'orbitUp',
  'orbitDown',
  'panLeft',
  'panRight',
  'panUp',
  'panDown',
  'zoomIn',
  'zoomOut',
  'reset',
  'toggleAutoRotate',
] as const;
export type SceneAction = (typeof SCENE_ACTIONS)[number];

export type Projection = 'perspective' | 'orthographic';

export interface Bounds {
  min: Vec3;
  max: Vec3;
}

/** A scene's `camera`, as authored. */
export interface CameraSettings {
  type: Projection;
  fov?: number;
  position?: Vec3;
  target?: Vec3;
}

/** A scene's `camera.limits`, as authored. */
export interface CameraLimits {
  minDistance?: number;
  maxDistance?: number;
  minPolar?: number;
  maxPolar?: number;
  minAzimuth?: number;
  maxAzimuth?: number;
  pan?: boolean;
  zoom?: boolean;
}

export interface Viewport {
  w: number;
  h: number;
}

/** Where a camera should end up. */
export interface View {
  azimuth: number;
  polar: number;
  distance: number;
  target: Vec3;
}

/** Everything about the camera between frames: pass it back to every call unchanged. */
export interface CameraState {
  projection: Projection;
  target: Vec3;
  radius: number;
  zoom: number;
  azimuth: number;
  polar: number;
  fov: number;
  height: number;
  velocity: { azimuth: number; polar: number; zoom: number; pan: Vec3 };
  limits: {
    minDistance: number;
    maxDistance: number;
    minPolar: number;
    maxPolar: number;
    azimuth: [number, number] | null;
    pan: boolean;
    zoom: boolean;
  };
  bounds: Bounds;
}

export interface StepInput {
  /** Degrees of azimuth and polar angle. */
  orbit?: [number, number];
  /** Log-zoom: positive moves in. */
  zoom?: number;
  /** View heights, right and up. */
  pan?: [number, number];
}

export interface StepOptions {
  damping: number;
  reducedMotion: boolean;
  autoRotate: boolean;
  /** Degrees per second. */
  autoRotateSpeed: number;
}

export interface HotspotPoint {
  id: string;
  position: Vec3;
  normal?: Vec3;
}

export interface StepRequest {
  state: CameraState;
  input?: StepInput;
  heldActions?: readonly SceneAction[];
  /** Seconds since the last frame. */
  dt: number;
  options?: StepOptions;
  goal?: View | null;
  viewport: Viewport;
  hotspots?: readonly HotspotPoint[];
}

/** What three needs to place its camera. */
export interface CameraPose {
  projection: Projection;
  position: Vec3;
  target: Vec3;
  up: Vec3;
  fov: number;
  near: number;
  far: number;
  zoom: number;
  /** The orthographic view's height at zoom 1. */
  height: number;
}

export interface ProjectedHotspot {
  id: string;
  /** CSS pixels from the viewport's top left. */
  x: number;
  y: number;
  /** As the depth buffer stores it: 0 at the near plane, 1 at the far one. */
  depth: number;
  inFrustum: boolean;
  facing: boolean;
}

export interface StepResult {
  state: CameraState;
  camera: CameraPose;
  hotspots: ProjectedHotspot[];
  /** Nothing moves and any goal was reached: no more frames are needed. */
  settled: boolean;
  goalReached: boolean;
}

export interface KeyPress {
  code: string;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
  keybindings?: Readonly<Record<string, string>>;
}

export interface ResolvedKey {
  action: SceneAction | null;
  preventDefault: boolean;
}

export interface LimitIssue {
  path: string;
  message: string;
}

/** The scene interaction module, answering each call synchronously. */
export class SceneInteraction {
  #wasm: WasmJson;

  /** `fresh` makes a new instance after a crash. */
  constructor(instance: WebAssembly.Instance, fresh: () => WebAssembly.Instance | undefined) {
    this.#wasm = new WasmJson(instance, 'scene interaction', PROTOCOL, fresh);
  }

  /** The first camera state: the authored camera, or one fitted to `bounds`. */
  init(request: { camera?: CameraSettings | null; limits?: CameraLimits | null; bounds: Bounds; viewport: Viewport }): CameraState {
    return this.#wasm.call<CameraState>({ op: 'sceneInit', ...request });
  }

  /** One frame. */
  step(request: StepRequest): StepResult {
    return this.#wasm.call<StepResult>({ op: 'sceneStep', ...request });
  }

  /** The action a key press means, if any. Tab, Escape, Enter, Space and modified keys never resolve. */
  resolveKey(press: KeyPress): ResolvedKey {
    return this.#wasm.call<ResolvedKey>({ op: 'sceneResolveKey', ...press });
  }

  /** The view that looks at a hotspot, within the state's limits. */
  frameHotspot(state: CameraState, position: Vec3, normal?: Vec3): View {
    return this.#wasm.call<View>({ op: 'sceneFrameHotspot', state, position, normal });
  }

  /** Hotspot ids top to bottom, then left to right, ties in authored order: for the editor's sort command. */
  readingOrder(state: CameraState, viewport: Viewport, hotspots: readonly HotspotPoint[]): string[] {
    return this.#wasm.call<string[]>({ op: 'sceneReadingOrder', state, viewport, hotspots });
  }

  /** Problems with authored limits; an empty list when they are fine. */
  validateLimits(limits: CameraLimits): LimitIssue[] {
    return this.#wasm.call<LimitIssue[]>({ op: 'sceneValidateLimits', limits });
  }
}
