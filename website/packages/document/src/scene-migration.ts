/**
 * @fileoverview The version 8 to 9 migration: 3D scenes reference a model asset and are checked.
 *
 * Version 8 scenes had a `modelUrl`, allowed any extra fields, and hotspots whose `action` could be any object. Nothing
 * rendered them (a `model3d` node was an empty placeholder), so the migration keeps what a version 9 scene can use and
 * drops the rest, without changing anything that was published.
 */

import { createUniqueId } from './ids.js';
import { validator } from './schema-validators.js';

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const isValid = (value: unknown, def: string): boolean => validator.validateDef(value, 'SiteDocument', def);

/** The schema's limits: `Vec3` coordinates, hotspots per scene, and a hotspot label's length. */
const MAX_COORDINATE = 1_000_000;
const MAX_HOTSPOTS = 32;
const MAX_LABEL = 120;
const MAX_INTENSITY = 100;
const MAX_POINT_LIGHTS = 8;
const HOTSPOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const KEY_CODE = /^(Key[A-Z]|Digit[0-9]|Arrow(Up|Down|Left|Right)|Equal|Minus|Numpad(Add|Subtract|[0-9])|Home|End|PageUp|PageDown|Bracket(Left|Right))$/;

/** A number brought within `min`..`max`, or `undefined` for one that is not a finite number. */
function clamped(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined;
}

const coordinate = (value: unknown): number | undefined => clamped(value, -MAX_COORDINATE, MAX_COORDINATE);

/** A `Vec3` with each coordinate brought within ±1e6, or `undefined` when it is not three numbers. */
function clampVec3(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const vec = value.map(coordinate);
  return vec.every((v) => v !== undefined) ? (vec as [number, number, number]) : undefined;
}

/**
 * A hotspot's position, never dropped: its label, link and description are worth more than where it was. Numbers
 * are clamped within ±1e6, anything else in a coordinate becomes 0, and a value that is not three entries becomes
 * the origin. The out-of-bounds reference issue then points such a hotspot out.
 */
function hotspotPosition(value: unknown): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) return [0, 0, 0];
  return value.map((v: unknown) => coordinate(v) ?? 0) as [number, number, number];
}

/** A label of 1 to 120 characters. */
function label(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return (text === '' ? fallback : text).slice(0, MAX_LABEL);
}

/** A hotspot id the schema accepts and no earlier hotspot of the scene has. */
function hotspotId(value: unknown, taken: Set<string>): string {
  let id = typeof value === 'string' ? value.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[_-]+/, '').slice(0, 64) : '';
  if (!HOTSPOT_ID.test(id) || taken.has(id)) id = createUniqueId('hotspot', (candidate) => taken.has(candidate));
  taken.add(id);
  return id;
}

/**
 * One hotspot as version 9 accepts it: a link without a URL or a navigation without a view becomes info, a button
 * whose action is not one of the allowed ones frames the hotspot, and an unknown type becomes info.
 */
function migrateHotspot(hotspot: Raw, taken: Set<string>): Raw {
  const next: Raw = { id: hotspotId(hotspot.id, taken), position: hotspotPosition(hotspot.position), label: label(hotspot.label, 'Hotspot') };
  const normal = clampVec3(hotspot.normal);
  if (normal) next.normal = normal;
  if (typeof hotspot.description === 'string') next.description = hotspot.description.slice(0, 1000);
  const url = typeof hotspot.url === 'string' && hotspot.url !== '' ? hotspot.url : undefined;
  const view = isValid(hotspot.view, 'SceneView') ? hotspot.view : undefined;
  if (hotspot.type === 'link' && url) Object.assign(next, { type: 'link', url });
  else if (hotspot.type === 'navigation' && view) Object.assign(next, { type: 'navigation', view });
  else if (hotspot.type === 'button') {
    next.type = 'button';
    next.action = isValid(hotspot.action, 'HotspotAction') ? hotspot.action : { type: 'frame' };
  } else next.type = 'info';
  return next;
}

/** The scene's camera, keeping the fields that are valid. */
function migrateCamera(camera: unknown): Raw {
  if (!isRecord(camera)) return { type: 'perspective' };
  const next: Raw = { type: camera.type === 'orthographic' ? 'orthographic' : 'perspective' };
  if (typeof camera.fov === 'number' && camera.fov >= 1 && camera.fov <= 179) next.fov = camera.fov;
  for (const key of ['position', 'target', 'up'] as const) {
    const vec = clampVec3(camera[key]);
    if (vec) next[key] = vec;
  }
  if (isValid(camera.limits, 'CameraLimits')) next.limits = camera.limits;
  return next;
}

/** An intensity within the schema's 0 to 100, or `undefined` for one that is not a number. */
const intensity = (value: unknown): number | undefined => clamped(value, 0, MAX_INTENSITY);

/**
 * The scene's lights as version 9 accepts them: intensities clamped to 0–100, at most 8 point lights, and only a
 * malformed light dropped (a directional one needs a direction that is not zero). Nothing left means no lighting.
 */
function migrateLighting(lighting: unknown): Raw | undefined {
  if (!isRecord(lighting)) return undefined;
  const next: Raw = {};
  const ambient = intensity(lighting.ambient);
  if (ambient !== undefined) next.ambient = ambient;
  const sun = isRecord(lighting.directional) ? lighting.directional : undefined;
  const sunPosition = clampVec3(sun?.position);
  const direction = clampVec3(sun?.direction);
  const sunIntensity = intensity(sun?.intensity);
  if (sunPosition && direction && direction.some((v) => v !== 0) && sunIntensity !== undefined) {
    next.directional = { intensity: sunIntensity, position: sunPosition, direction };
  }
  const bulbs = (Array.isArray(lighting.pointLights) ? lighting.pointLights : []).flatMap((light: unknown) => {
    if (!isRecord(light) || typeof light.id !== 'string') return [];
    const position = clampVec3(light.position);
    const bulb = intensity(light.intensity);
    return position && bulb !== undefined ? [{ id: light.id, intensity: bulb, position }] : [];
  });
  if (bulbs.length > 0) next.pointLights = bulbs.slice(0, MAX_POINT_LIGHTS);
  return Object.keys(next).length > 0 ? next : undefined;
}

/** The scene's keybindings, without the keys and actions version 9 does not allow. */
function migrateKeybindings(bindings: unknown): Raw | undefined {
  if (!isRecord(bindings)) return undefined;
  const kept = Object.entries(bindings).filter(([code, action]) => KEY_CODE.test(code) && isValid(action, 'SceneAction'));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * A scene as version 9 accepts it. A `modelUrl`, absolute or relative, becomes an asset of type `model`
 * (`model-<scene id>`, made unique), which is not bundled: the publisher links to it and says so. A scene with no
 * model URL is kept without a model, as one the editor has not finished.
 */
function migrateScene(scene: Raw, key: string, assets: Raw): Raw {
  let modelAssetId = typeof scene.modelAssetId === 'string' ? scene.modelAssetId : undefined;
  // An empty address is no model: the scene is kept, waiting for one.
  if (modelAssetId === undefined && typeof scene.modelUrl === 'string' && scene.modelUrl.trim() !== '') {
    const preferred = `model-${key}`;
    const id = Object.hasOwn(assets, preferred) ? createUniqueId(preferred, (candidate) => Object.hasOwn(assets, candidate)) : preferred;
    const asset = { id, type: 'model', url: scene.modelUrl };
    if (isValid(asset, 'AssetRef')) {
      assets[id] = asset;
      modelAssetId = id;
    }
  }
  const taken = new Set<string>();
  const hotspots = (Array.isArray(scene.hotspots) ? scene.hotspots : [])
    .filter(isRecord)
    .map((hotspot) => migrateHotspot(hotspot, taken))
    .slice(0, MAX_HOTSPOTS);
  const next: Raw = { id: key, ...(modelAssetId === undefined ? {} : { modelAssetId }), camera: migrateCamera(scene.camera), hotspots };
  if (typeof scene.posterAssetId === 'string') next.posterAssetId = scene.posterAssetId;
  if (typeof scene.description === 'string') next.description = scene.description.slice(0, 1000);
  if (isValid(scene.controls, 'SceneControls')) next.controls = scene.controls;
  const lighting = migrateLighting(scene.lighting);
  if (lighting) next.lighting = lighting;
  const keybindings = migrateKeybindings(scene.keybindings);
  if (keybindings) next.keybindings = keybindings;
  return next;
}

/**
 * A `model3d` node gets the label version 9 requires: its own, its name, or "3D model". A scene id that is not a
 * string is dropped; the node stays a 3D element waiting for a scene.
 */
function migrateNode(node: unknown): unknown {
  if (!isRecord(node) || node.type !== 'model3d') return node;
  const { sceneId, ...properties } = isRecord(node.properties) ? node.properties : {};
  const name = typeof node.name === 'string' ? node.name : '3D model';
  return {
    ...node,
    properties: { ...properties, ...(typeof sceneId === 'string' ? { sceneId } : {}), label: label(properties.label, label(name, '3D model')) },
  };
}

/**
 * Version 9 checks 3D scenes: a scene names a `model` asset instead of a URL, its camera can have limits and its
 * controls are set, hotspots are typed (a link needs a URL, a navigation a view, a button one of a closed set of
 * actions) with at most 32 per scene, keybindings name allowed keys and actions, and coordinates stay within ±1e6.
 * `model3d` nodes name their scene and label. Scenes allowed extra fields until now, so an older editor would load
 * a version 9 scene and lose its model reference; the bump makes it refuse the document instead.
 */
export function v8ToV9(doc: Raw): Raw {
  const assets: Raw = isRecord(doc.assets) ? { ...doc.assets } : {};
  const scenes: Raw = {};
  for (const [key, scene] of Object.entries(isRecord(doc.scenes) ? doc.scenes : {})) {
    // Even a scene that is not an object keeps its key, so the nodes that show it still find a scene.
    scenes[key] = migrateScene(isRecord(scene) ? scene : {}, key, assets);
  }
  const nodes = isRecord(doc.nodes)
    ? Object.fromEntries(Object.entries(doc.nodes).map(([id, node]) => [id, migrateNode(node)]))
    : doc.nodes;
  return { ...doc, scenes, assets, nodes };
}
