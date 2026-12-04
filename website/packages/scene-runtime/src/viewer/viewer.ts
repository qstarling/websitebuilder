/**
 * The scene viewer: the module the boot script imports once a scene nears the viewport (`assets/scene-viewer.<h>.js`).
 * It holds what the scenes on a page share: the Wasm module, the load queue (two models at a time), the WebGL
 * context budget, and one IntersectionObserver that tells each scene when it is on screen.
 */
import { loadSceneInteraction } from '../load.js';
import { ContextPool, LoadQueue, contextLimit } from './budget.js';
import { readSceneData } from './data.js';
import { LiveScene, type ViewerHost } from './live-scene.js';
import { stageParts } from './stage.js';

const scenes = new Map<Element, LiveScene>();
const queue = new LoadQueue(2);
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
let warned = false;

const pool = new ContextPool<LiveScene>(
  contextLimit((navigator as Navigator & { deviceMemory?: number }).deviceMemory),
  (scene) => scene.lastSeen,
  (scene) => scene.dispose(),
);

const host: ViewerHost = {
  interaction: loadSceneInteraction,
  acquire: (scene) => pool.acquire(scene),
  release: (scene) => pool.release(scene),
  reducedMotion: () => reducedMotionQuery.matches,
  warnStatic(reason) {
    if (warned) return;
    warned = true;
    console.warn(`[pb-scene] Showing the 3D scenes on this page as images and lists: ${reason}.`);
  },
};

/** Which scenes are on screen: they draw frames; one coming back after it was sent to its poster loads again. */
const visibility = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const scene = scenes.get(entry.target);
    if (!scene) continue;
    scene.visible = entry.isIntersecting;
    if (entry.isIntersecting && scene.status === 'poster') void queue.run(() => scene.load());
  }
});

const everyScene = (action: (scene: LiveScene) => void) => (): void => {
  for (const scene of scenes.values()) action(scene);
};
reducedMotionQuery.addEventListener('change', everyScene((scene) => scene.motionChanged()));
document.addEventListener('visibilitychange', everyScene((scene) => scene.wake()));
// pagehide, not unload, so the page can still go into the back/forward cache.
addEventListener('pagehide', everyScene((scene) => scene.sleep()));
addEventListener('pageshow', everyScene((scene) => scene.wake()));

/** Turns a scene's static markup into a live view, loading it as soon as the queue allows. */
export function mount(figure: HTMLElement): void {
  if (scenes.has(figure)) return;
  const data = readSceneData(figure);
  const parts = stageParts(figure);
  if (!data || !parts) {
    host.warnStatic('a scene has data the viewer cannot read');
    return;
  }
  const scene = new LiveScene(parts, data, host);
  scenes.set(figure, scene);
  visibility.observe(figure);
  void queue.run(() => scene.load());
}
