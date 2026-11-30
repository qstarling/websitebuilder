/**
 * Reading the JSON the renderer writes into a scene's `<script type="application/json" class="pb-scene-data">`.
 * The page is the publisher's output, but the viewer still checks every field it uses: a value it cannot use makes
 * the scene stay static rather than throw half way through enhancing it.
 */
import type { SceneData, SceneHotspotData } from '@portfolio-blog/renderer';
import type { CameraLimits, CameraSettings, Vec3, View } from '../interaction.js';

export type { SceneData, SceneHotspotData };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function vec3(value: unknown): Vec3 | undefined {
  return Array.isArray(value) && value.length === 3 && value.every(isNumber) ? (value as Vec3) : undefined;
}

export function readView(value: unknown): View | undefined {
  if (!isObject(value)) return undefined;
  const target = vec3(value.target);
  const { azimuth, polar, distance } = value;
  if (!target || !isNumber(azimuth) || !isNumber(polar) || !isNumber(distance)) return undefined;
  return { azimuth, polar, distance, target };
}

function readHotspot(value: unknown): SceneHotspotData | undefined {
  if (!isObject(value) || typeof value.id !== 'string') return undefined;
  const position = vec3(value.position);
  if (!position) return undefined;
  const normal = vec3(value.normal);
  const view = readView(value.view);
  const hotspot: SceneHotspotData = { id: value.id, position };
  if (normal) hotspot.normal = normal;
  if (view) hotspot.view = view;
  if (isObject(value.action)) hotspot.action = value.action as SceneHotspotData['action'];
  return hotspot;
}

/** The scene's data, or `undefined` when there is none the viewer can use. */
export function readSceneData(figure: Element): SceneData | undefined {
  const script = figure.querySelector('script.pb-scene-data');
  let data: unknown;
  try {
    data = JSON.parse(script?.textContent ?? '');
  } catch {
    return undefined;
  }
  if (!isObject(data) || data.version !== 1 || typeof data.model !== 'string' || typeof data.wasm !== 'string') return undefined;
  if (typeof data.sceneId !== 'string' || !isObject(data.controls) || !Array.isArray(data.hotspots)) return undefined;
  const controls = data.controls;
  const hotspots = data.hotspots.map(readHotspot);
  if (hotspots.some((hotspot) => hotspot === undefined)) return undefined;
  return {
    version: 1,
    sceneId: data.sceneId,
    model: data.model,
    wasm: data.wasm,
    camera: isObject(data.camera) ? (data.camera as unknown as CameraSettings) : null,
    limits: isObject(data.limits) ? (data.limits as CameraLimits) : null,
    controls: {
      autoRotate: controls.autoRotate === true,
      autoRotateSpeed: isNumber(controls.autoRotateSpeed) ? controls.autoRotateSpeed : 0,
      damping: isNumber(controls.damping) ? controls.damping : 0.5,
      load: controls.load === 'interaction' ? 'interaction' : 'visible',
    },
    keybindings: isObject(data.keybindings) ? (data.keybindings as Record<string, string>) : {},
    hotspots: hotspots as SceneHotspotData[],
  };
}
