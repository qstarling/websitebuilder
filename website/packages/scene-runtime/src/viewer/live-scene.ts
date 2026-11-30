/**
 * One scene on a published page, from its poster to a live WebGL view and back.
 *
 * States: `poster` (the static markup), `loading` (aria-busy, progress in the status line), `ready` (the canvas fades
 * in and the hotspots float over it) and `error` (the poster stays, the status line says what went wrong, the list
 * still works). A page that cannot run it at all (no WebGL2, Wasm refused by the CSP, a lost context) shows the
 * static markup, as without JavaScript.
 *
 * Frames are drawn only while something moves, the scene is on screen and the document is visible. The crate does
 * the camera maths each frame; three draws.
 */
import {
  Box3,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  WebGLRenderer,
  type Material,
  type Object3D,
  type Texture,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type {
  CameraPose,
  CameraState,
  SceneAction,
  SceneInteraction,
  StepInput,
  StepOptions,
  StepResult,
  Vec3,
  View,
  Viewport,
} from '../interaction.js';
import type { SceneData, SceneHotspotData } from './data.js';
import { HeldKeys, isContinuous, reducedMotionStep } from './held-keys.js';
import { DepthPass, hiddenHotspots } from './occlusion.js';
import { enhanceStage, restoreStatic, showStatic, statusLine, type StageParts } from './stage.js';

// The decoder compiles its own Wasm as soon as it is imported. Where the CSP refuses that, the boot script has
// already stopped; this keeps the refusal from surfacing as an unhandled rejection anyway.
MeshoptDecoder.ready?.catch(() => {});

/** `lost`: the WebGL context was lost; the static markup shows until the browser restores it. */
export type SceneStatus = 'poster' | 'loading' | 'ready' | 'error' | 'lost';

/** What every scene on the page shares. */
export interface ViewerHost {
  interaction(url: string): Promise<SceneInteraction>;
  /** Takes a WebGL context, sending other scenes back to their posters if the page is at its limit. */
  acquire(scene: LiveScene): void;
  release(scene: LiveScene): void;
  reducedMotion(): boolean;
  /** Warns once per page about a page that cannot show its scenes, however many it has. */
  warnStatic(reason: string): void;
}

/** A model or module that failed to load: the scene shows its error state, with this message for the visitor. */
class LoadError extends Error {}

/** A page that cannot draw the scene at all: it shows the static markup. */
class StaticFallback extends Error {}

const WHEEL_ZOOM = 0.0015;
/** CSS pixels per wheel line (`deltaMode` 1, as Firefox reports a mouse wheel). A page is the stage's height. */
const WHEEL_LINE = 16;

/** Degrees of orbit per CSS pixel dragged, relative to the stage's height. */
const DRAG_DEGREES = 180;

export class LiveScene {
  status: SceneStatus = 'poster';
  /** When the scene was last on screen; Infinity while it is. */
  lastSeen = 0;
  #visible = false;

  #interaction?: SceneInteraction;
  #renderer?: WebGLRenderer;
  #scene?: Scene;
  #camera?: PerspectiveCamera | OrthographicCamera;
  #depth?: DepthPass;
  #state?: CameraState;
  #home?: View;
  #pose?: CameraPose;
  #viewport: Viewport = { w: 1, h: 1 };
  #goal: View | null = null;
  #input: Required<StepInput> = { orbit: [0, 0], zoom: 0, pan: [0, 0] };
  readonly #held = new HeldKeys();
  #autoRotate: boolean;
  #frame = 0;
  #lastTime = 0;
  #listeners?: AbortController;
  #resize?: ResizeObserver;
  readonly #pointers = new Map<number, { x: number; y: number }>();

  constructor(
    readonly parts: StageParts,
    readonly data: SceneData,
    private readonly host: ViewerHost,
  ) {
    this.#autoRotate = data.controls.autoRotate;
  }

  get visible(): boolean {
    return this.#visible;
  }

  set visible(visible: boolean) {
    this.#visible = visible;
    this.lastSeen = visible ? Infinity : performance.now();
    this.wake();
  }

  /** Fetches the module and model and starts drawing. Failing, it shows the error state or the static markup. */
  async load(): Promise<void> {
    if (this.status === 'loading' || this.status === 'ready') return;
    this.#setStatus('loading', 'Loading the 3D model…');
    try {
      const [interaction, buffer] = await Promise.all([this.#loadInteraction(), this.#fetchModel()]);
      const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, '').catch((cause: unknown) => {
        throw new LoadError('The 3D model could not be read.', { cause });
      });
      this.#start(interaction, gltf.scene);
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Draws frames again if anything needs them. */
  wake(): void {
    if (this.status !== 'ready' || !this.#visible || document.hidden || this.#frame !== 0) return;
    this.#frame = requestAnimationFrame(this.#tick);
  }

  /** Stops drawing until {@link wake}: for pagehide, which must leave the page as it was for the back/forward cache. */
  sleep(): void {
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#lastTime = 0;
  }

  /** Frees the WebGL context and everything on the GPU, and goes back to the poster. */
  dispose(): void {
    this.sleep();
    this.#listeners?.abort();
    this.#resize?.disconnect();
    this.#held.clear();
    this.#pointers.clear();
    if (this.#scene) disposeObject(this.#scene);
    this.#depth?.dispose();
    if (this.#renderer) {
      this.#renderer.dispose();
      this.#renderer.forceContextLoss();
      this.host.release(this);
    }
    this.#renderer = this.#scene = this.#camera = this.#depth = undefined;
    restoreStatic(this.parts);
    this.status = 'poster';
    this.parts.figure.dataset.pbSceneStatus = 'poster';
  }

  async #loadInteraction(): Promise<SceneInteraction> {
    try {
      return await this.host.interaction(this.data.wasm);
    } catch (cause) {
      // A CSP without 'wasm-unsafe-eval' refuses to compile it: the page can never run the scene.
      if (cause instanceof WebAssembly.CompileError || cause instanceof EvalError) throw new StaticFallback(String(cause));
      throw new LoadError('The 3D viewer could not be loaded.', { cause });
    }
  }

  /** The model's bytes, with progress from Content-Length in the status line. */
  async #fetchModel(): Promise<ArrayBuffer> {
    const response = await fetch(this.data.model).catch((cause: unknown) => {
      throw new LoadError('The 3D model could not be loaded.', { cause });
    });
    if (!response.ok || !response.body) {
      throw new LoadError('The 3D model could not be loaded.', { cause: new Error(`HTTP ${response.status}`) });
    }
    const total = Number(response.headers.get('content-length')) || 0;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let shown = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      const percent = total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : -1;
      // Every tenth is enough for a polite live region.
      if (percent >= 0 && Math.floor(percent / 10) !== Math.floor(shown / 10)) {
        shown = percent;
        statusLine(this.parts).textContent = `Loading the 3D model, ${percent}%…`;
      }
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes.buffer;
  }

  #start(interaction: SceneInteraction, model: Object3D): void {
    if (this.status !== 'loading') return;
    const canvas = document.createElement('canvas');
    canvas.className = 'pb-scene-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const context = canvas.getContext('webgl2', { antialias: true, alpha: true, powerPreference: 'low-power' });
    if (!context) throw new StaticFallback('WebGL2 is not available');
    this.#interaction = interaction;
    this.#renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: true });
    // Only once the renderer exists: dispose() releases the slot with it, so a failed start leaves none behind.
    this.host.acquire(this);
    this.#renderer.setClearColor(0x000000, 0);
    this.#renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.#scene = new Scene();
    this.#scene.add(model, new HemisphereLight(0xffffff, 0x555555, 1.5));
    const sun = new DirectionalLight(0xffffff, 2);
    sun.position.set(3, 5, 4);
    this.#scene.add(sun);
    this.#depth = new DepthPass();
    this.#measure();
    const box = new Box3().setFromObject(model);
    const bounds = box.isEmpty() ? { min: [0, 0, 0] as Vec3, max: [0, 0, 0] as Vec3 } : { min: box.min.toArray(), max: box.max.toArray() };
    this.#state = interaction.init({ camera: this.data.camera, limits: this.data.limits, bounds, viewport: this.#viewport });
    this.#home = viewOf(this.#state);
    this.#camera = this.#state.projection === 'orthographic' ? new OrthographicCamera() : new PerspectiveCamera();
    this.parts.stage.prepend(canvas);
    enhanceStage(this.parts);
    this.#listen(canvas);
    this.#showPause();
    this.parts.figure.classList.add('pb-scene-ready');
    this.#setStatus('ready', '');
    if (this.parts.figure.dataset.pbFocus !== undefined) {
      delete this.parts.figure.dataset.pbFocus;
      this.parts.stage.focus();
    }
    this.wake();
  }

  #fail(error: unknown): void {
    if (error instanceof StaticFallback) {
      this.host.warnStatic(error.message);
      this.dispose();
      statusLine(this.parts).remove();
      return;
    }
    this.dispose();
    this.#setStatus('error', error instanceof LoadError ? error.message : 'The 3D model could not be shown.');
    console.warn('[pb-scene]', error, error instanceof Error ? error.cause : undefined);
  }

  #setStatus(status: SceneStatus, message: string): void {
    this.status = status;
    const { figure } = this.parts;
    figure.dataset.pbSceneStatus = status;
    if (status === 'loading') figure.setAttribute('aria-busy', 'true');
    else figure.removeAttribute('aria-busy');
    statusLine(this.parts).textContent = message;
  }

  #measure(): void {
    const { clientWidth, clientHeight } = this.parts.stage;
    this.#viewport = { w: Math.max(1, clientWidth), h: Math.max(1, clientHeight) };
    this.#renderer?.setSize(this.#viewport.w, this.#viewport.h, false);
  }

  readonly #tick = (now: number): void => {
    this.#frame = 0;
    if (this.status !== 'ready') return;
    const dt = this.#lastTime === 0 ? 0 : (now - this.#lastTime) / 1000;
    this.#lastTime = now;
    let result: StepResult;
    try {
      result = this.#step(dt);
    } catch (error) {
      this.#fail(error);
      return;
    }
    this.#state = result.state;
    if (result.goalReached) this.#goal = null;
    this.#draw(result);
    if (result.settled && this.#held.active(performance.now()).length === 0) {
      this.#lastTime = 0;
      this.#checkOcclusion(result);
    } else {
      this.wake();
    }
  };

  #step(dt: number): StepResult {
    const input = this.#input;
    this.#input = { orbit: [0, 0], zoom: 0, pan: [0, 0] };
    const reducedMotion = this.host.reducedMotion();
    const options: StepOptions = {
      damping: this.data.controls.damping,
      reducedMotion,
      autoRotate: this.#autoRotate && !reducedMotion,
      autoRotateSpeed: this.data.controls.autoRotateSpeed,
    };
    return this.#interaction!.step({
      state: this.#state!,
      input,
      heldActions: this.#held.active(performance.now()),
      dt,
      options,
      goal: this.#goal,
      viewport: this.#viewport,
      hotspots: this.data.hotspots,
    });
  }

  #draw(result: StepResult): void {
    const pose = result.camera;
    this.#pose = pose;
    const camera = this.#camera!;
    camera.position.fromArray(pose.position);
    camera.up.fromArray(pose.up);
    camera.lookAt(...pose.target);
    camera.near = pose.near;
    camera.far = pose.far;
    const aspect = this.#viewport.w / this.#viewport.h;
    if (camera instanceof PerspectiveCamera) {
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
    this.#renderer!.render(this.#scene!, camera);
    for (const hotspot of result.hotspots) {
      const item = this.parts.items.get(hotspot.id);
      if (!item) continue;
      const x = Math.min(this.#viewport.w, Math.max(0, hotspot.x));
      const y = Math.min(this.#viewport.h, Math.max(0, hotspot.y));
      // Centred on the point: the list item is laid out from the stage's top left.
      item.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
      // Out of view or facing away is dimmed until the settled camera's depth pass says more.
      if (!hotspot.inFrustum || !hotspot.facing) item.dataset.pbDim = '';
      else delete item.dataset.pbDim;
    }
    const state = result.state;
    const distance = state.projection === 'orthographic' ? state.radius / state.zoom : state.radius;
    // For tests and debugging: where the camera is, in the crate's terms.
    this.parts.figure.dataset.pbCamera = `${state.azimuth.toFixed(2)} ${state.polar.toFixed(2)} ${distance.toFixed(3)}`;
  }

  /** Dims the hotspots the model hides, now that the camera has stopped. */
  #checkOcclusion(result: StepResult): void {
    const pose = this.#pose;
    if (!pose || !this.#renderer || !this.#depth) return;
    const pixels = this.#depth.read(this.#renderer, this.#scene!, this.#camera!);
    const { min, max } = result.state.bounds;
    const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
    const hidden = hiddenHotspots(pixels, result.hotspots, this.#viewport, pose, size * 0.02);
    for (const id of hidden) {
      const item = this.parts.items.get(id);
      if (item) item.dataset.pbDim = '';
    }
    // The depth pass drew over nothing visible, but the last frame must be drawn again for the screen.
    this.#renderer.render(this.#scene!, this.#camera!);
  }

  #listen(canvas: HTMLCanvasElement): void {
    this.#listeners = new AbortController();
    const signal = this.#listeners.signal;
    const { stage, figure } = this.parts;
    stage.addEventListener('pointerdown', this.#pointerDown, { signal });
    stage.addEventListener('pointermove', this.#pointerMove, { signal });
    stage.addEventListener('pointerup', this.#pointerUp, { signal });
    stage.addEventListener('pointercancel', this.#pointerUp, { signal });
    stage.addEventListener('wheel', this.#wheel, { signal, passive: false });
    stage.addEventListener('focus', () => stage.setAttribute('role', 'application'), { signal });
    stage.addEventListener('blur', () => stage.setAttribute('role', 'group'), { signal });
    figure.addEventListener('keydown', this.#keyDown, { signal });
    figure.addEventListener('keyup', (event) => this.#held.release(event.code), { signal });
    figure.addEventListener('focusin', this.#focusIn, { signal });
    figure.addEventListener('click', this.#click, { signal });
    canvas.addEventListener('webglcontextlost', this.#contextLost, { signal });
    canvas.addEventListener('webglcontextrestored', this.#contextRestored, { signal });
    this.#resize = new ResizeObserver(() => {
      this.#measure();
      this.#lastTime = 0;
      this.wake();
    });
    this.#resize.observe(stage);
  }

  /** Any input from the visitor stops auto-rotation and any glide toward a goal. */
  #interact(): void {
    if (this.#autoRotate) {
      this.#autoRotate = false;
      this.#showPause();
    }
    this.#goal = null;
  }

  #addInput(input: StepInput): void {
    this.#input.orbit[0] += input.orbit?.[0] ?? 0;
    this.#input.orbit[1] += input.orbit?.[1] ?? 0;
    this.#input.zoom += input.zoom ?? 0;
    this.#input.pan[0] += input.pan?.[0] ?? 0;
    this.#input.pan[1] += input.pan?.[1] ?? 0;
    this.wake();
  }

  readonly #pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.button !== 2) return;
    this.parts.stage.setPointerCapture?.(event.pointerId);
    this.#pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    this.#interact();
  };

  readonly #pointerMove = (event: PointerEvent): void => {
    const previous = this.#pointers.get(event.pointerId);
    if (!previous) return;
    if (this.#pointers.size === 2) {
      const other = [...this.#pointers].find(([id]) => id !== event.pointerId)![1];
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(event.clientX - other.x, event.clientY - other.y);
      if (before > 0 && after > 0) this.#addInput({ zoom: Math.log(after / before) });
    } else {
      const h = this.#viewport.h;
      const [dx, dy] = [event.clientX - previous.x, event.clientY - previous.y];
      if (event.shiftKey || event.buttons === 2) this.#addInput({ pan: [-dx / h, dy / h] });
      else this.#addInput({ orbit: [(-dx / h) * DRAG_DEGREES, (-dy / h) * DRAG_DEGREES] });
    }
    this.#pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };

  readonly #pointerUp = (event: PointerEvent): void => {
    this.#pointers.delete(event.pointerId);
  };

  /** The wheel zooms only while the stage has focus, or with Ctrl held, so it never traps a page scrolling past. */
  readonly #wheel = (event: WheelEvent): void => {
    if (document.activeElement !== this.parts.stage && !event.ctrlKey) return;
    event.preventDefault();
    this.#interact();
    const unit = event.deltaMode === 1 ? WHEEL_LINE : event.deltaMode === 2 ? this.#viewport.h : 1;
    this.#addInput({ zoom: -event.deltaY * unit * WHEEL_ZOOM });
  };

  readonly #keyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.#escape(event);
      return;
    }
    const target = event.target as HTMLElement;
    // Keys belong to the stage and the hotspots only, not to text a hotspot's panel might hold.
    if (target !== this.parts.stage && !this.parts.list?.contains(target)) return;
    const { action, preventDefault } = this.#interaction!.resolveKey({
      code: event.code,
      shift: event.shiftKey,
      alt: event.altKey,
      ctrl: event.ctrlKey,
      meta: event.metaKey,
      keybindings: this.data.keybindings,
    });
    if (preventDefault) event.preventDefault();
    if (action) this.#runAction(action, event.code);
  };

  #runAction(action: SceneAction, code: string): void {
    this.#interact();
    if (action === 'reset') {
      this.#goal = this.#home ?? null;
    } else if (action === 'toggleAutoRotate') {
      this.#toggleAutoRotate();
    } else if (isContinuous(action)) {
      const step = this.host.reducedMotion() ? reducedMotionStep(action) : null;
      if (step) this.#addInput(step);
      else this.#held.press(code, action, performance.now());
    }
    this.wake();
  }

  /** Escape closes an open info panel (back to its summary), or else moves from a hotspot to the stage. */
  #escape(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    const details = target.closest('details');
    if (details?.open && this.parts.list?.contains(details)) {
      details.open = false;
      details.querySelector<HTMLElement>('summary')?.focus();
      event.preventDefault();
    } else if (this.parts.list?.contains(target)) {
      this.parts.stage.focus();
      event.preventDefault();
    }
  }

  /** Focusing a hotspot frames it, so a keyboard user sees what they reached. */
  readonly #focusIn = (event: FocusEvent): void => {
    const hotspot = this.#hotspotOf(event.target);
    if (!hotspot || !this.#state) return;
    this.#interact();
    this.#goal = this.#interaction!.frameHotspot(this.#state, hotspot.position, hotspot.normal);
    this.wake();
  };

  readonly #click = (event: MouseEvent): void => {
    const target = event.target as HTMLElement;
    if (target.closest('.pb-scene-pause')) {
      this.#toggleAutoRotate();
      return;
    }
    const button = target.closest('button[data-pb-hotspot]');
    const hotspot = button ? this.#hotspotOf(button) : undefined;
    if (!hotspot || !this.#state) return;
    this.#interact();
    if (hotspot.view) this.#goal = hotspot.view;
    else if (hotspot.action) this.#hotspotAction(hotspot);
    this.wake();
  };

  /** A button hotspot's action, from the closed set the schema allows. Nothing else runs. */
  #hotspotAction(hotspot: SceneHotspotData): void {
    const action = hotspot.action!;
    switch (action.type) {
      case 'frame':
        this.#goal = this.#interaction!.frameHotspot(this.#state!, hotspot.position, hotspot.normal);
        break;
      case 'setView':
        this.#goal = action.view;
        break;
      case 'resetCamera':
        this.#goal = this.#home ?? null;
        break;
      case 'toggleAutoRotate':
        this.#toggleAutoRotate();
        break;
      case 'dispatch':

        this.parts.figure.dispatchEvent(new CustomEvent('pb-scene-action', {
          detail: { sceneId: this.data.sceneId, hotspotId: hotspot.id, name: action.name },
          bubbles: true,
        }));
        break;
    }
  }

  #hotspotOf(target: EventTarget | null): SceneHotspotData | undefined {
    const item = (target as HTMLElement | null)?.closest?.<HTMLElement>('[data-pb-hotspot-id]');
    if (!item || !this.parts.list?.contains(item)) return undefined;
    return this.data.hotspots.find((hotspot) => hotspot.id === item.dataset.pbHotspotId);
  }

  #toggleAutoRotate(): void {
    this.#autoRotate = !this.#autoRotate;
    this.#lastTime = 0;
    this.#showPause();
    this.wake();
  }

  /** Auto-rotation needs a visible control to stop it; under reduced motion there is none to stop. */
  #showPause(): void {
    let pause = this.parts.figure.querySelector<HTMLButtonElement>('.pb-scene-pause');
    if (!this.data.controls.autoRotate || this.host.reducedMotion()) {
      pause?.remove();
      return;
    }
    if (!pause) {
      pause = document.createElement('button');
      pause.type = 'button';
      pause.className = 'pb-scene-pause';
      // After the hotspots, so Tab still goes from the stage to the first hotspot.
      (this.parts.list ?? this.parts.stage).after(pause);
    }
    pause.textContent = this.#autoRotate ? 'Pause rotation' : 'Resume rotation';
    pause.setAttribute('aria-pressed', String(!this.#autoRotate));
  }

  /** Reduced motion was switched on or off while the page was open. */
  motionChanged(): void {
    if (this.status !== 'ready') return;
    this.#showPause();
    this.wake();
  }

  /**
   * Asks for the context back, and until it comes shows the static markup. `lost` is a state of its own, so a scene
   * scrolled away and back is not loaded a second time on top of this one.
   */
  readonly #contextLost = (event: Event): void => {
    event.preventDefault();
    this.sleep();
    this.#held.clear();
    this.#pointers.clear();
    showStatic(this.parts);
    this.#setStatus('lost', '');
    this.host.warnStatic('the WebGL context was lost');
  };

  /** three sets its own state up again on the new context; the scene only needs to be live and drawn again. */
  readonly #contextRestored = (): void => {
    if (this.status !== 'lost') return;
    enhanceStage(this.parts);
    this.parts.figure.classList.add('pb-scene-ready');
    this.#showPause();
    this.#setStatus('ready', '');
    this.#lastTime = 0;
    this.wake();
  };
}

function viewOf(state: CameraState): View {
  const distance = state.projection === 'orthographic' ? state.radius / state.zoom : state.radius;
  return { azimuth: state.azimuth, polar: state.polar, distance, target: state.target };
}

/** Frees every geometry, material and texture under `root`. */
function disposeObject(root: Object3D): void {
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    object.geometry.dispose();
    const materials: Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if ((value as Texture | null)?.isTexture) (value as Texture).dispose();
      }
      material.dispose();
    }
  });
}
