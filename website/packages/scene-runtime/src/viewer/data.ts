/**
 * Reading the JSON the renderer writes into a scene's `<script type="application/json" class="pb-scene-data">`.
 * The page is the publisher's output, but the viewer still checks every field it uses: a value it cannot use makes
 * the scene stay static rather than throw half way through enhancing it.
 */
import type { SceneData, SceneHotspotData, SceneLighting } from '@portfolio-blog/renderer';
import type { CameraLimits, CameraSettings, Vec3, View } from '../interaction.js';

export type { SceneData, SceneHotspotData, SceneLighting };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function vec3(value: unknown): Vec3 | undefined {
  return Array.isArray(value) && value.length === 3 && value.every(isNumber) ? (value as Vec3) : undefined;
}

function readView(value: unknown): View | undefined {
  if (!isObject(value)) return undefined;
  const target = vec3(value.target);
  const { azimuth, polar, distance } = value;
  if (!target || !isNumber(azimuth) || !isNumber(polar) || !isNumber(distance)) return undefined;
  return { azimuth, polar, distance, target };
}

/** The names a `dispatch` action may carry, as the schema allows. */
export const DISPATCH_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** A button hotspot's action, if it is one of the closed set and well formed; anything else is dropped. */
function readAction(value: unknown): SceneHotspotData['action'] {
  if (!isObject(value)) return undefined;
  switch (value.type) {
    case 'frame':
    case 'resetCamera':
    case 'toggleAutoRotate':
      return { type: value.type };
    case 'setView': {
      const view = readView(value.view);
      return view ? { type: 'setView', view } : undefined;
    }
    case 'dispatch':
      return typeof value.name === 'string' && DISPATCH_NAME.test(value.name) ? { type: 'dispatch', name: value.name } : undefined;
    default:
      return undefined;
  }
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
  const action = readAction(value.action);
  if (action) hotspot.action = action;
  return hotspot;
}

const intensity = (value: unknown): number => (isNumber(value) ? Math.min(100, Math.max(0, value)) : 0);

/** The author's lights, keeping the well-formed ones; `null` (the viewer's defaults) when none are set. */
function readLighting(value: unknown): SceneLighting | null {
  if (!isObject(value)) return null;
  const sun = isObject(value.directional) ? value.directional : undefined;
  const sunPosition = vec3(sun?.position);
  const direction = vec3(sun?.direction);
  return {
    ambient: intensity(value.ambient),
    directional: sun && sunPosition && direction ? { intensity: intensity(sun.intensity), position: sunPosition, direction } : null,
    pointLights: (Array.isArray(value.pointLights) ? value.pointLights : []).flatMap((light: unknown) => {
      const position = isObject(light) ? vec3(light.position) : undefined;
      return isObject(light) && position ? [{ intensity: intensity(light.intensity), position }] : [];
    }),
  };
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
    lighting: readLighting(data.lighting),
    hotspots: hotspots as SceneHotspotData[],
  };
}
