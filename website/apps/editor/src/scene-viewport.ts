/**
 * The scene dialog's live view: three.js draws the model, and the scene module (the same Rust/Wasm crate a published
 * page runs) does the camera maths, so the view here moves as it will for visitors. It also turns a click into a
 * point on the model, for placing and dragging hotspots, and renders posters.
 *
 * This module imports three.js. Only `scene-state.ts` imports it, dynamically, when the dialog opens or a command
 * needs the scene module, so an editor that never opens a 3D scene never downloads it.
 */

import {
  GLTFLoader,
  MeshoptDecoder,
  THREE,
  loadEditorSceneInteraction,
  sceneLights,
  type CameraSettings,
  type CameraLimits,
  type CameraState,
  type HotspotPoint,
  type ProjectedHotspot,
  type SceneAction,
  type SceneInteraction,
  type StepInput,
  type StepResult,
  type Vec3,
  type View,
  type Viewport,
} from '@portfolio-blog/scene-runtime/editor';
import type { SceneLighting } from '@portfolio-blog/renderer';
import { viewDistance } from './scene-editing';

export type { CameraState, HotspotPoint, ProjectedHotspot, SceneInteraction, Vec3 };

// The decoder compiles its own Wasm on import; a failure shows when a compressed model is read, not as a rejection.
MeshoptDecoder.ready?.catch(() => {});

/** What the viewport shows of a scene: its authored camera and limits, damping, lights and hotspots. */
interface ViewportScene {
  camera: CameraSettings;
  /** The scene's own lights, as the published page gets them; null for the viewer's default lights. */
  lighting: SceneLighting | null;
  limits?: CameraLimits;
  damping: number;
  keybindings?: Readonly<Record<string, string>>;
  hotspots: readonly HotspotPoint[];
}

interface ViewportEvents {
  /** After each frame: where the hotspots are on screen, and the camera. */
  frame(hotspots: readonly ProjectedHotspot[], state: CameraState): void;
}

/** A point on the model, in the model's space: where the click hit, and the surface's normal there. */
export interface ModelPoint {
  position: Vec3;
  normal?: Vec3;
}

/** Degrees of orbit per CSS pixel dragged, relative to the view's height (as on a published page). */
const DRAG_DEGREES = 180;
const WHEEL_ZOOM = 0.0015;
/** How far one key press moves the camera: keys repeat while held, so each is a small step. */
const KEY_STEP: Partial<Record<SceneAction, StepInput>> = {
  orbitLeft: { orbit: [-10, 0] },
  orbitRight: { orbit: [10, 0] },
  orbitUp: { orbit: [0, -10] },
  orbitDown: { orbit: [0, 10] },
  panLeft: { pan: [-0.05, 0] },
  panRight: { pan: [0.05, 0] },
  panUp: { pan: [0, 0.05] },
  panDown: { pan: [0, -0.05] },
  zoomIn: { zoom: 0.15 },
  zoomOut: { zoom: -0.15 },
};

/**
 * `hit` (a raycaster intersection, in world space) in the model's space: `root` is the glTF's scene, whose space
 * hotspots are authored in. The face normal is in the hit mesh's own space, so it goes through that mesh's normal
 * matrix to the world first.
 */
export function toModelSpace(hit: THREE.Intersection, root: THREE.Object3D): ModelPoint {
  root.updateWorldMatrix(true, true);
  const toModel = root.matrixWorld.clone().invert();
  const position = hit.point.clone().applyMatrix4(toModel).toArray() as Vec3;
  if (!hit.face) return { position };
  const normal = hit.face.normal
    .clone()
    .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
    .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(toModel))
    .normalize();
  return { position, normal: normal.toArray() as Vec3 };
}

/** The scene module, compiled once per editor session. */
export function loadInteraction(): Promise<SceneInteraction> {
  return loadEditorSceneInteraction();
}

export class SceneViewport {
  readonly canvas: HTMLCanvasElement;
  #renderer: THREE.WebGLRenderer;
  #scene = new THREE.Scene();
  #camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = new THREE.PerspectiveCamera();
  #model?: THREE.Object3D;
  #lights: THREE.Object3D[] = [];
  /** The lights `#lights` were made from, so an edit that does not change them keeps them. */
  #lightingKey = '';
  #bounds: { min: Vec3; max: Vec3 } = { min: [-1, -1, -1], max: [1, 1, 1] };
  #data: ViewportScene;
  #state?: CameraState;
  #goal: View | null = null;
  #input: Required<StepInput> = { orbit: [0, 0], zoom: 0, pan: [0, 0] };
  #viewport: Viewport = { w: 1, h: 1 };
  #frame = 0;
  #lastTime = 0;
  #pointer: { id: number; x: number; y: number } | null = null;
  /** How far the pointer moved during the last press, so a click can be told from a drag that orbited. */
  #moved = 0;
  #resize: ResizeObserver;
  #listeners = new AbortController();

  constructor(
    private readonly host: HTMLElement,
    private readonly interaction: SceneInteraction,
    data: ViewportScene,
    private readonly events: ViewportEvents,
  ) {
    this.#data = data;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'scene-viewport-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    // Kept after each frame so "Capture poster" can read the picture whenever it is asked for.
    this.#renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.#renderer.setClearColor(0x000000, 0);
    this.#renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.#light(data.lighting);
    host.prepend(this.canvas);
    this.#measure();
    this.#resize = new ResizeObserver(() => {
      this.#measure();
      this.wake();
    });
    this.#resize.observe(host);
    this.#listen();
  }

  /** Fetches and shows the model at `url`, then frames it as its start view says. Throws a message to show. */
  async load(url: string): Promise<void> {
    let buffer: ArrayBuffer;
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      buffer = await response.arrayBuffer();
    } catch (cause) {
      throw new Error(`The model could not be loaded from the asset server (${String(cause)}).`);
    }
    const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, '').catch((cause: unknown) => {
      throw new Error(`The model could not be read (${String(cause)}).`);
    });
    if (this.#model) this.#scene.remove(this.#model);
    this.#model = gltf.scene;
    this.#scene.add(gltf.scene);
    const box = new THREE.Box3().setFromObject(gltf.scene);
    // Bounds from the loaded model, as the published viewer takes them, so the start view frames the same.
    if (!box.isEmpty()) this.#bounds = { min: box.min.toArray() as Vec3, max: box.max.toArray() as Vec3 };
    this.goToStartView();
  }

  /** New scene data from the document: an edit or an undo. The camera stays where it is unless its type changed. */
  update(data: ViewportScene): void {
    const retyped = data.camera.type !== this.#data.camera.type;
    this.#data = data;
    this.#light(data.lighting);
    if (retyped || !this.#state) this.goToStartView();
    else this.#state = { ...this.#state, limits: this.#init(data.camera).limits };
    this.wake();
  }

  /** The camera as the document's start view has it (fitted to the model when it has none). */
  goToStartView(): void {
    this.#state = this.#init(this.#data.camera);
    this.#goal = null;
    this.#lastTime = 0;
    this.wake();
  }

  /** The camera fitted to the model, keeping the camera type and limits: the start view "Frame model" offers. */
  frameModel(): void {
    this.#goal = this.#viewOf(this.#init({ type: this.#data.camera.type, fov: this.#data.camera.fov }));
    this.wake();
  }

  /** The published viewer's lights for `lighting`, in place of the ones shown. */
  #light(lighting: SceneLighting | null): void {
    const key = JSON.stringify(lighting);
    if (key === this.#lightingKey && this.#lights.length > 0) return;
    this.#lightingKey = key;
    this.#scene.remove(...this.#lights);
    for (const light of this.#lights) if (light instanceof THREE.Light) light.dispose();
    this.#lights = sceneLights(lighting);
    if (this.#lights.length > 0) this.#scene.add(...this.#lights);
    // For tests and debugging, like data-scene-camera: the viewer's default rig, or how many of the scene's own lights
    // (a sun's target is not a light).
    this.host.dataset.sceneLights = lighting ? `own ${this.#lights.filter((light) => light instanceof THREE.Light).length}` : 'default';
  }

  #init(camera: CameraSettings): CameraState {
    return this.interaction.init({ camera, limits: this.#data.limits ?? null, bounds: this.#bounds, viewport: this.#viewport });
  }

  #viewOf(state: CameraState): View {
    return { azimuth: state.azimuth, polar: state.polar, distance: viewDistance(state), target: state.target };
  }

  /** The camera now, for "Set start view" and a navigation hotspot's view. */
  get state(): CameraState | undefined {
    return this.#state;
  }

  /** The loaded model's bounds, for the scene module's reading order. */
  get bounds(): { min: Vec3; max: Vec3 } {
    return this.#bounds;
  }

  get viewport(): Viewport {
    return this.#viewport;
  }

  /** Whether the last press on the view moved far enough to be a drag (an orbit), not a click. */
  get dragged(): boolean {
    return this.#moved > 4;
  }

  /** The point on the model under a screen position, or null where the model is not. */
  pick(clientX: number, clientY: number): ModelPoint | null {
    if (!this.#model) return null;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const raycaster = new THREE.Raycaster();
    this.#camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, this.#camera);
    const hit = raycaster.intersectObject(this.#model, true)[0];
    return hit ? toModelSpace(hit, this.#model) : null;
  }

  /** The point on the model in the middle of the view: where the keyboard places a hotspot. */
  pickCentre(): ModelPoint | null {
    const rect = this.canvas.getBoundingClientRect();
    return this.pick(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  /** The view as it is now, as an image file for a poster. */
  capture(): Promise<Blob> {
    this.#render();
    return new Promise((resolve, reject) => {
      this.canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The view could not be captured.'))), 'image/png');
    });
  }

  /** A key on the view: the scene's bindings and defaults, as on a published page. Returns whether it used it. */
  key(event: KeyboardEvent): boolean {
    const { action, preventDefault } = this.interaction.resolveKey({
      code: event.code,
      shift: event.shiftKey,
      alt: event.altKey,
      ctrl: event.ctrlKey,
      meta: event.metaKey,
      keybindings: this.#data.keybindings,
    });
    if (preventDefault) event.preventDefault();
    if (action === 'reset') this.goToStartView();
    else if (action && KEY_STEP[action]) this.#addInput(KEY_STEP[action]!);
    return action !== null;
  }

  wake(): void {
    if (this.#frame === 0) this.#frame = requestAnimationFrame(this.#tick);
  }

  dispose(): void {
    cancelAnimationFrame(this.#frame);
    this.#listeners.abort();
    this.#resize.disconnect();
    this.#scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        for (const value of Object.values(material)) if (value instanceof THREE.Texture) value.dispose();
        material.dispose();
      }
    });
    this.#renderer.dispose();
    this.#renderer.forceContextLoss();
    this.canvas.remove();
  }

  #measure(): void {
    this.#viewport = { w: Math.max(1, this.host.clientWidth), h: Math.max(1, this.host.clientHeight) };
    this.#renderer.setSize(this.#viewport.w, this.#viewport.h, false);
    this.#lastTime = 0;
  }

  #addInput(input: StepInput): void {
    this.#goal = null;
    this.#input.orbit[0] += input.orbit?.[0] ?? 0;
    this.#input.orbit[1] += input.orbit?.[1] ?? 0;
    this.#input.zoom += input.zoom ?? 0;
    this.#input.pan[0] += input.pan?.[0] ?? 0;
    this.#input.pan[1] += input.pan?.[1] ?? 0;
    this.wake();
  }

  #listen(): void {
    const signal = this.#listeners.signal;
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 && event.button !== 2) return;
      canvas.setPointerCapture?.(event.pointerId);
      this.#pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
      this.#moved = 0;
    }, { signal });
    canvas.addEventListener('pointermove', (event) => {
      const last = this.#pointer;
      if (!last || last.id !== event.pointerId) return;
      const h = this.#viewport.h;
      const [dx, dy] = [event.clientX - last.x, event.clientY - last.y];
      this.#moved += Math.hypot(dx, dy);
      if (event.shiftKey || event.buttons === 2) this.#addInput({ pan: [-dx / h, dy / h] });
      else this.#addInput({ orbit: [(-dx / h) * DRAG_DEGREES, (-dy / h) * DRAG_DEGREES] });
      this.#pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }, { signal });
    const up = () => { this.#pointer = null; };
    canvas.addEventListener('pointerup', up, { signal });
    canvas.addEventListener('pointercancel', up, { signal });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), { signal });
    // The dialog is modal and the view fills it, so the wheel always zooms here.
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      this.#addInput({ zoom: -event.deltaY * WHEEL_ZOOM });
    }, { signal, passive: false });
  }

  readonly #tick = (now: number): void => {
    this.#frame = 0;
    if (!this.#state) return;
    const dt = this.#lastTime === 0 ? 0 : (now - this.#lastTime) / 1000;
    this.#lastTime = now;
    const input = this.#input;
    this.#input = { orbit: [0, 0], zoom: 0, pan: [0, 0] };
    const result = this.interaction.step({
      state: this.#state,
      input,
      dt,
      options: { damping: this.#data.damping, reducedMotion: false, autoRotate: false, autoRotateSpeed: 0 },
      goal: this.#goal,
      viewport: this.#viewport,
      hotspots: this.#data.hotspots,
    });
    this.#state = result.state;
    if (result.goalReached) this.#goal = null;
    this.#draw(result);
    if (result.settled) this.#lastTime = 0;
    else this.wake();
  };

  #draw(result: StepResult): void {
    const pose = result.camera;
    if ((pose.projection === 'orthographic') !== (this.#camera instanceof THREE.OrthographicCamera)) {
      this.#camera = pose.projection === 'orthographic' ? new THREE.OrthographicCamera() : new THREE.PerspectiveCamera();
    }
    const camera = this.#camera;
    camera.position.fromArray(pose.position);
    camera.up.fromArray(pose.up);
    camera.lookAt(...pose.target);
    camera.near = pose.near;
    camera.far = pose.far;
    const aspect = this.#viewport.w / this.#viewport.h;
    if (camera instanceof THREE.PerspectiveCamera) {
      camera.fov = pose.fov;
      camera.aspect = aspect;
    } else {
      camera.top = pose.height / 2;
      camera.bottom = -pose.height / 2;
      camera.left = -camera.top * aspect;
      camera.right = camera.top * aspect;
      camera.zoom = pose.zoom;
    }
    camera.updateProjectionMatrix();
    this.#render();
    const state = result.state;
    // For tests and debugging, as on a published page: where the camera is, in the crate's terms. Only once a frame
    // with the model has been drawn: the view draws frames while the model is still loading, and a test that waits
    // for this must then find the model on screen.
    if (this.#model) this.host.dataset.sceneCamera = `${state.azimuth.toFixed(2)} ${state.polar.toFixed(2)} ${viewDistance(state).toFixed(3)}`;
    // And whether the camera is still gliding, as the step that drew this frame says: not guessed from the position
    // above staying the same for a while, which a slow GPU's frames far apart (and its rounding) make it do mid-glide.
    this.host.toggleAttribute('data-scene-moving', !result.settled);
    this.events.frame(result.hotspots, state);
  }

  #render(): void {
    this.#renderer.render(this.#scene, this.#camera);
  }
}
