/**
 * The edits the 3D scene panel and dialog make, as pure functions of the document: which scene a 3D element shows,
 * its model and poster, the start view, limits and controls, hotspots and keybindings. Each returns a new document
 * for the editor's commit path, which validates it; none of them load three.js or the scene module.
 */

import {
  addHotspot,
  addScene,
  getScene,
  reorderHotspot,
  updateHotspot,
  updateScene,
  type AssetRef,
  type CameraLimits,
  type CameraSettings,
  type Hotspot,
  type HotspotAction,
  type LightingSettings,
  type Node,
  type PointLight,
  type Scene3D,
  type SceneAction,
  type SceneControls,
  type SceneView,
  type SiteDocument,
  type Vec3,
} from '@portfolio-blog/document';
import type { SceneLighting } from '@portfolio-blog/renderer';
import type { CameraState } from '@portfolio-blog/scene-runtime';

/** What a new 3D element is called until it is given a label. */
export const DEFAULT_MODEL_LABEL = '3D model';

/** How a scene behaves when it sets none: the renderer's defaults, so turning controls on changes nothing at first. */
export const DEFAULT_CONTROLS: SceneControls = { autoRotate: false, autoRotateSpeed: 0, damping: 0.5, load: 'visible' };
/** The speed auto-rotation starts at when it is switched on with no speed set, in degrees per second. */
export const DEFAULT_ROTATE_SPEED = 15;

export const HOTSPOT_TYPES = ['info', 'link', 'button', 'navigation'] as const satisfies readonly Hotspot['type'][];
export const ACTION_TYPES = ['frame', 'setView', 'resetCamera', 'toggleAutoRotate', 'dispatch'] as const satisfies readonly HotspotAction['type'][];
/** A `dispatch` action's name, as the schema allows. */
export const DISPATCH_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** A 3D element's scene id (none while it waits for one) and label; null for any other node. */
export function model3dProperties(node: Node | null | undefined): { sceneId: string | undefined; label: string } | null {
  if (node?.type !== 'model3d') return null;
  const { sceneId, label } = node.properties ?? {};
  return { sceneId: typeof sceneId === 'string' ? sceneId : undefined, label: typeof label === 'string' ? label : '' };
}

/** The scene a 3D element shows, if it exists. */
export function sceneOfNode(doc: SiteDocument, node: Node | null | undefined): Scene3D | undefined {
  const sceneId = model3dProperties(node)?.sceneId;
  return sceneId === undefined ? undefined : getScene(doc, sceneId);
}

function own(doc: SiteDocument, id: string | undefined): AssetRef | undefined {
  return id !== undefined && Object.hasOwn(doc.assets, id) ? doc.assets[id] : undefined;
}

/** The scene's model asset, when it is one. */
export function modelAsset(doc: SiteDocument, scene: Scene3D): AssetRef | undefined {
  const asset = own(doc, scene.modelAssetId);
  return asset?.type === 'model' ? asset : undefined;
}

/** The scene's poster image, when it has one. */
export function posterAsset(doc: SiteDocument, scene: Scene3D): AssetRef | undefined {
  const asset = own(doc, scene.posterAssetId);
  return asset?.type === 'image' ? asset : undefined;
}

/** A short description of a model asset, e.g. `chair.glb · 1,204 triangles · 2 textures`. */
export function describeModel(asset: AssetRef): string {
  const meta = asset.metadata;
  const name = meta && typeof meta.originalName === 'string' ? meta.originalName : asset.id;
  if (!asset.model) return `${name} · not processed by the asset pipeline`;
  const { triangles, textures } = asset.model;
  const plural = (n: number, one: string) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
  return `${name} · ${plural(triangles, 'triangle')} · ${plural(textures, 'texture')}`;
}

function withNodeProperties(doc: SiteDocument, nodeId: string, patch: Record<string, unknown>): SiteDocument {
  const node = doc.nodes[nodeId];
  if (!node) return doc;
  return { ...doc, nodes: { ...doc.nodes, [nodeId]: { ...node, properties: { ...node.properties, ...patch } } } };
}

/**
 * Shows an uploaded model in a 3D element: the asset is added, and the element's scene gets it as its model, or,
 * when the element shows no scene yet (as a new element does), a new scene is made for it.
 */
export function placeModel(doc: SiteDocument, nodeId: string, asset: AssetRef): SiteDocument {
  const node = doc.nodes[nodeId];
  if (!model3dProperties(node)) return doc;
  const withAsset = { ...doc, assets: { ...doc.assets, [asset.id]: asset } };
  const scene = sceneOfNode(doc, node);
  if (scene) {
    // A start view and limits chosen for another model would not fit this one's size and shape; a scene waiting for
    // its first model keeps what it has.
    const camera = scene.modelAssetId === undefined ? scene.camera : { type: scene.camera.type };
    return updateScene(withAsset, scene.id, { modelAssetId: asset.id, camera });
  }
  const added = addScene(withAsset, asset.id);
  return withNodeProperties(added.document, nodeId, { sceneId: added.scene.id });
}

/** Starts a scene with no model yet for a 3D element, which shows it. */
export function newScene(doc: SiteDocument, nodeId: string): SiteDocument {
  if (!model3dProperties(doc.nodes[nodeId])) return doc;
  const added = addScene(doc);
  return withNodeProperties(added.document, nodeId, { sceneId: added.scene.id });
}

/** Points a 3D element at another scene of the document. */
export function showScene(doc: SiteDocument, nodeId: string, sceneId: string): SiteDocument {
  return getScene(doc, sceneId) ? withNodeProperties(doc, nodeId, { sceneId }) : doc;
}

export function setModelLabel(doc: SiteDocument, nodeId: string, label: string): SiteDocument {
  return withNodeProperties(doc, nodeId, { label });
}

/** Adds the poster image and shows it for the scene. */
export function placePoster(doc: SiteDocument, sceneId: string, asset: AssetRef): SiteDocument {
  if (!getScene(doc, sceneId)) return doc;
  return updateScene({ ...doc, assets: { ...doc.assets, [asset.id]: asset } }, sceneId, { posterAssetId: asset.id });
}

/** The scene without a field; `updateScene` merges, so it cannot remove one. */
function withoutField(doc: SiteDocument, sceneId: string, field: 'posterAssetId' | 'description' | 'controls' | 'keybindings' | 'lighting'): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const { [field]: _removed, ...rest } = scene;
  return { ...doc, scenes: { ...doc.scenes, [sceneId]: rest } };
}

export function removePoster(doc: SiteDocument, sceneId: string): SiteDocument {
  return withoutField(doc, sceneId, 'posterAssetId');
}

/** Sets the description shown under the scene; empty text removes it. */
export function setDescription(doc: SiteDocument, sceneId: string, text: string): SiteDocument {
  return text === '' ? withoutField(doc, sceneId, 'description') : updateScene(doc, sceneId, { description: text });
}

/** A scene reference issue as a sentence for the panel, naming the part of the scene it is about. */
export function describeSceneIssue(issue: { path: string; message: string }, scene: Scene3D | undefined): string {
  const [part, index] = issue.path.split('/').slice(3);
  const hotspot = part === 'hotspots' ? scene?.hotspots?.[Number(index)] : undefined;
  const where: Record<string, string> = { modelAssetId: 'Model', posterAssetId: 'Poster', camera: 'Camera limits', lighting: 'Lights', hotspots: hotspot ? `Hotspot “${hotspot.label}”` : 'A hotspot' };
  const sentence = issue.message.charAt(0).toUpperCase() + issue.message.slice(1);
  return part !== undefined && where[part] ? `${where[part]}: ${issue.message}.` : `${sentence}.`;
}

// =============================================================================
// Camera
// =============================================================================

/** The distance the camera behaves as if it were at: an orthographic camera stays put and zooms instead. */
export function viewDistance(state: CameraState): number {
  return state.projection === 'orthographic' ? state.radius / state.zoom : state.radius;
}

/** Where the camera is looking from, as the crate places it: azimuth from +Z toward +X about +Y, polar from +Y. */
export function eyePosition(target: Vec3, azimuth: number, polar: number, distance: number): Vec3 {
  const az = (azimuth * Math.PI) / 180;
  const pol = (polar * Math.PI) / 180;
  const s = Math.sin(pol);
  return [target[0] + distance * s * Math.sin(az), target[1] + distance * Math.cos(pol), target[2] + distance * s * Math.cos(az)];
}

/** Rounds to 4 decimals, so a document holds readable numbers rather than float noise. */
export const round4 = (value: number): number => Math.round(value * 1e4) / 1e4 || 0;
export const roundVec = (v: readonly number[]): Vec3 => [round4(v[0]!), round4(v[1]!), round4(v[2]!)];

/**
 * The scene's camera starting where `state` is now. The position is at the view's distance, so an orthographic
 * camera starts with the same framing too (the crate reads its zoom back from that distance).
 */
export function setStartView(doc: SiteDocument, sceneId: string, state: CameraState): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const position = roundVec(eyePosition(state.target, state.azimuth, state.polar, viewDistance(state)));
  return updateScene(doc, sceneId, { camera: { ...scene.camera, position, target: roundVec(state.target) } });
}

/** Forgets the start view, so the viewer fits the model in view again. */
export function clearStartView(doc: SiteDocument, sceneId: string): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const { position: _p, target: _t, up: _u, ...camera } = scene.camera;
  return updateScene(doc, sceneId, { camera });
}

export function setCamera(doc: SiteDocument, sceneId: string, patch: Partial<CameraSettings>): SiteDocument {
  const scene = getScene(doc, sceneId);
  return scene ? updateScene(doc, sceneId, { camera: { ...scene.camera, ...patch } }) : doc;
}

/** The view the camera is in now, for a navigation hotspot or a "go to view" action. */
export function viewOf(state: CameraState): SceneView {
  return {
    azimuth: round4(((((state.azimuth + 180) % 360) + 360) % 360) - 180),
    polar: round4(state.polar),
    distance: Math.max(1e-4, round4(viewDistance(state))),
    target: roundVec(state.target),
  };
}

// =============================================================================
// Limits and controls
// =============================================================================

/** The radius of the sphere around a box. */
function boundsRadius(bounds: { min: Vec3; max: Vec3 } | undefined): number {
  if (!bounds) return 1;
  const r = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) / 2;
  return r > 0 ? r : 1;
}

/**
 * Limits to start from when they are switched on: the crate's own defaults for the model (half its radius to four
 * times the distance that fits it in a 45° view), every angle and pan and zoom allowed.
 */
export function initialLimits(bounds: { min: Vec3; max: Vec3 } | undefined): CameraLimits {
  const radius = boundsRadius(bounds);
  const fitted = radius / Math.sin(Math.PI / 8);
  return { minDistance: round4(radius / 2), maxDistance: round4(fitted * 4), minPolar: 0, maxPolar: 180, pan: true, zoom: true };
}

/** Sets or (with `undefined`) removes the scene's camera limits. */
export function setLimits(doc: SiteDocument, sceneId: string, limits: CameraLimits | undefined): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const { limits: _old, ...camera } = scene.camera;
  return updateScene(doc, sceneId, { camera: limits ? { ...camera, limits } : camera });
}

/** Changes some limits; an azimuth range is set or removed as a pair, as the schema requires. */
export function patchLimits(doc: SiteDocument, sceneId: string, patch: Partial<CameraLimits>): SiteDocument {
  const limits = getScene(doc, sceneId)?.camera.limits;
  return limits ? setLimits(doc, sceneId, { ...limits, ...patch }) : doc;
}

export function setAzimuthRange(doc: SiteDocument, sceneId: string, range: [number, number] | null): SiteDocument {
  const limits = getScene(doc, sceneId)?.camera.limits;
  if (!limits) return doc;
  const { minAzimuth: _min, maxAzimuth: _max, ...rest } = limits;
  return setLimits(doc, sceneId, range ? { ...rest, minAzimuth: range[0], maxAzimuth: range[1] } : rest);
}

/** Changes some controls, starting from the defaults the first time. */
export function patchControls(doc: SiteDocument, sceneId: string, patch: Partial<SceneControls>): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const controls = { ...DEFAULT_CONTROLS, ...scene.controls, ...patch };
  if (patch.autoRotate === true && controls.autoRotateSpeed === 0) controls.autoRotateSpeed = DEFAULT_ROTATE_SPEED;
  return updateScene(doc, sceneId, { controls });
}

// =============================================================================
// Lights
// =============================================================================

/** The most point lights a scene may have (the schema's `maxItems`). */
export const MAX_POINT_LIGHTS = 8;

/**
 * A scene's lights as the published viewer gets them (as the renderer writes them): null keeps the viewer's default
 * lights, and an ambient light left out is none.
 */
export function sceneLighting(lighting: LightingSettings | undefined): SceneLighting | null {
  if (!lighting || Object.keys(lighting).length === 0) return null;
  return {
    ambient: lighting.ambient ?? 0,
    directional: lighting.directional ?? null,
    pointLights: (lighting.pointLights ?? []).map(({ intensity, position }) => ({ intensity, position })),
  };
}

/**
 * The rig switching to the author's own lights starts from: about the viewer's defaults (a soft light from every
 * side and a sun above, in front and to the right, shining at the model's centre), so the model does not go dark.
 */
export function initialLighting(bounds: { min: Vec3; max: Vec3 } | undefined): LightingSettings {
  const radius = boundsRadius(bounds);
  const centre: Vec3 = bounds ? [0, 1, 2].map((axis) => (bounds.min[axis]! + bounds.max[axis]!) / 2) as Vec3 : [0, 0, 0];
  const position = roundVec([centre[0] + radius * 3, centre[1] + radius * 5, centre[2] + radius * 4]);
  return { ambient: 1.5, directional: { intensity: 2, position, direction: [-3, -5, -4] } };
}

/** Sets the scene's own lights, or (with `undefined`) goes back to the viewer's defaults. */
export function setLighting(doc: SiteDocument, sceneId: string, lighting: LightingSettings | undefined): SiteDocument {
  return lighting === undefined ? withoutField(doc, sceneId, 'lighting') : updateScene(doc, sceneId, { lighting });
}

/** Changes the scene's own lights; `undefined` in the patch removes that light. */
export function patchLighting(doc: SiteDocument, sceneId: string, patch: Partial<LightingSettings>): SiteDocument {
  const lighting = getScene(doc, sceneId)?.lighting;
  if (!lighting) return doc;
  const next: Record<string, unknown> = { ...lighting, ...patch };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  return setLighting(doc, sceneId, next as LightingSettings);
}

/**
 * A list of point lights as the generated type spells it: `maxItems` makes it a union of tuples. Callers keep to the
 * limit ({@link MAX_POINT_LIGHTS}), and the commit path validates it anyway.
 */
const pointLightList = (lights: PointLight[]): LightingSettings['pointLights'] => lights as LightingSettings['pointLights'];

/** Adds a point light above the model's top, with the first free id. */
export function addPointLight(doc: SiteDocument, sceneId: string, bounds: { min: Vec3; max: Vec3 } | undefined): SiteDocument {
  const lights: PointLight[] = getScene(doc, sceneId)?.lighting?.pointLights ?? [];
  if (lights.length >= MAX_POINT_LIGHTS) return doc;
  const taken = new Set(lights.map((light) => light.id));
  let n = lights.length + 1;
  while (taken.has(`light-${n}`)) n += 1;
  const top: Vec3 = bounds ? [(bounds.min[0] + bounds.max[0]) / 2, bounds.max[1] + boundsRadius(bounds), (bounds.min[2] + bounds.max[2]) / 2] : [0, 2, 0];
  return patchLighting(doc, sceneId, { pointLights: pointLightList([...lights, { id: `light-${n}`, intensity: 10, position: roundVec(top) }]) });
}

export function updatePointLight(doc: SiteDocument, sceneId: string, id: string, patch: Partial<Omit<PointLight, 'id'>>): SiteDocument {
  const lights: PointLight[] = getScene(doc, sceneId)?.lighting?.pointLights ?? [];
  return patchLighting(doc, sceneId, { pointLights: pointLightList(lights.map((light) => (light.id === id ? { ...light, ...patch } : light))) });
}

export function removePointLight(doc: SiteDocument, sceneId: string, id: string): SiteDocument {
  const lights = (getScene(doc, sceneId)?.lighting?.pointLights ?? []).filter((light) => light.id !== id);
  return patchLighting(doc, sceneId, { pointLights: lights.length > 0 ? pointLightList(lights) : undefined });
}

// =============================================================================
// Hotspots
// =============================================================================

/** The label a new hotspot gets: the first "Hotspot n" the scene does not use. */
export function nextHotspotLabel(scene: Scene3D): string {
  const taken = new Set((scene.hotspots ?? []).map((hotspot) => hotspot.label));
  let n = (scene.hotspots ?? []).length + 1;
  while (taken.has(`Hotspot ${n}`)) n += 1;
  return `Hotspot ${n}`;
}

/** Adds an info hotspot where the model was clicked, with the surface's normal there. */
export function placeHotspot(
  doc: SiteDocument,
  sceneId: string,
  position: Vec3,
  normal: Vec3 | undefined,
): { document: SiteDocument; hotspot: Hotspot | undefined } {
  const scene = getScene(doc, sceneId);
  if (!scene) return { document: doc, hotspot: undefined };
  return addHotspot(doc, sceneId, {
    position: roundVec(position),
    ...(normal ? { normal: roundVec(normal) } : {}),
    label: nextHotspotLabel(scene),
    type: 'info',
  });
}

/**
 * The hotspot as another type, with what that type needs: a link a URL (`/` until one is typed), a navigation
 * hotspot a view (`view`, the camera's now), a button an action (framing the hotspot). Fields only another type
 * reads are dropped, so the document says what the hotspot does.
 */
export function retypeHotspot(hotspot: Hotspot, type: Hotspot['type'], view: SceneView): Hotspot {
  const { url, view: oldView, action, ...common } = hotspot;
  switch (type) {
    case 'link': return { ...common, type, url: url ?? '/' };
    case 'navigation': return { ...common, type, view: oldView ?? view };
    case 'button': return { ...common, type, action: action ?? { type: 'frame' } };
    default: return { ...common, type };
  }
}

/** A button's action of `type`, keeping what the old one had where it fits. */
export function actionOfType(type: HotspotAction['type'], previous: HotspotAction | undefined, view: SceneView): HotspotAction {
  switch (type) {
    case 'setView': return { type, view: previous?.type === 'setView' ? previous.view : view };
    case 'dispatch': return { type, name: previous?.type === 'dispatch' ? previous.name : 'hotspot-action' };
    default: return { type };
  }
}

/** Replaces a hotspot whole: `updateHotspot` merges, and a retyped hotspot drops fields. */
export function replaceHotspot(doc: SiteDocument, sceneId: string, hotspot: Hotspot): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  return updateScene(doc, sceneId, { hotspots: (scene.hotspots ?? []).map((h) => (h.id === hotspot.id ? hotspot : h)) });
}

/** Sets or (with empty text) removes a hotspot's description. */
export function setHotspotDescription(doc: SiteDocument, sceneId: string, hotspot: Hotspot, text: string): SiteDocument {
  if (text !== '') return updateHotspot(doc, sceneId, hotspot.id, { description: text });
  const { description: _d, ...rest } = hotspot;
  return replaceHotspot(doc, sceneId, rest);
}

/** The hotspots in `ids` order (the reading order the scene module worked out); ids it did not list keep theirs, after. */
export function sortHotspots(doc: SiteDocument, sceneId: string, ids: readonly string[]): SiteDocument {
  let next = doc;
  ids.forEach((id, index) => {
    next = reorderHotspot(next, sceneId, id, index);
  });
  return next;
}

// =============================================================================
// Keybindings
// =============================================================================

/** The keys a binding can use (the schema's `propertyNames`). */
export const BINDABLE_KEY = /^(Key[A-Z]|Digit[0-9]|Arrow(Up|Down|Left|Right)|Equal|Minus|Numpad(Add|Subtract|[0-9])|Home|End|PageUp|PageDown|Bracket(Left|Right))$/;
/** Keys the published scene handles itself: focus, closing, pressing. */
const RESERVED_KEYS = new Set(['Tab', 'Escape', 'Enter', 'NumpadEnter', 'Space']);
/** What a key does with no binding (`default_binding` in crates/scene-interaction/src/keys.rs). */
export const DEFAULT_KEYS: Readonly<Record<string, SceneAction>> = {
  ArrowLeft: 'orbitLeft',
  ArrowRight: 'orbitRight',
  ArrowUp: 'orbitUp',
  ArrowDown: 'orbitDown',
  Equal: 'zoomIn',
  NumpadAdd: 'zoomIn',
  PageUp: 'zoomIn',
  Minus: 'zoomOut',
  NumpadSubtract: 'zoomOut',
  PageDown: 'zoomOut',
  Home: 'reset',
};

/**
 * What each key action is called, in the schema's order. The scene-runtime package has the same list, but importing
 * its entry here would tie the scene panel's chunk to the chunk with three.js.
 */
export const ACTION_LABELS: Readonly<Record<SceneAction, string>> = {
  orbitLeft: 'Orbit left',
  orbitRight: 'Orbit right',
  orbitUp: 'Orbit up',
  orbitDown: 'Orbit down',
  panLeft: 'Pan left',
  panRight: 'Pan right',
  panUp: 'Pan up',
  panDown: 'Pan down',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  reset: 'Reset the camera',
  toggleAutoRotate: 'Start or stop rotating',
};

export const SCENE_ACTIONS = Object.keys(ACTION_LABELS) as SceneAction[];

/** A key as people read it: `KeyR` is R, `Digit1` is 1, `ArrowLeft` is ←. */
export function keyLabel(code: string): string {
  const arrows: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  const named: Record<string, string> = {
    Equal: '=', Minus: '-', NumpadAdd: 'Numpad +', NumpadSubtract: 'Numpad -', BracketLeft: '[', BracketRight: ']',
    PageUp: 'Page Up', PageDown: 'Page Down',
  };
  if (arrows[code]) return arrows[code];
  if (named[code]) return named[code];
  const match = /^(?:Key|Digit)(.)$/.exec(code) ?? /^Numpad(\d)$/.exec(code);
  if (match) return code.startsWith('Numpad') ? `Numpad ${match[1]}` : match[1]!;
  return code;
}

export interface KeyPress {
  code: string;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

/** Why a key cannot be bound, or that it replaces a default; `ok: false` is an error, `ok: true` a note or nothing. */
export type KeyCheck = { ok: false; message: string } | { ok: true; note?: string };

/**
 * Whether `press` can be bound to an action in `bindings`. Tab, Escape, Enter and Space, and any key held with Ctrl,
 * Alt or ⌘, are reserved: visitors need them to move through the page and use its shortcuts. A key another binding
 * of the scene already uses is a conflict. A key with a default (the arrows, + and -, Home) may be bound, which
 * replaces its default; the note says so.
 */
export function checkKey(press: KeyPress, bindings: Readonly<Record<string, string>>): KeyCheck {
  if (press.ctrl || press.alt || press.meta) {
    return { ok: false, message: 'Keys held with Ctrl, Alt or ⌘ are reserved for the browser’s own shortcuts.' };
  }
  if (RESERVED_KEYS.has(press.code)) {
    return { ok: false, message: `${keyLabel(press.code)} is reserved: visitors use it to move through and press things on the page.` };
  }
  if (!BINDABLE_KEY.test(press.code)) {
    return { ok: false, message: `${keyLabel(press.code)} cannot be bound. Use a letter, a digit, an arrow, + or -, [ or ], Home, End, Page Up or Page Down.` };
  }
  const bound = bindings[press.code];
  if (bound !== undefined) {
    const label = ACTION_LABELS[bound as SceneAction] ?? bound;
    return { ok: false, message: `${keyLabel(press.code)} is already bound to “${label}”. Remove that binding first.` };
  }
  const builtIn = DEFAULT_KEYS[press.code];
  return builtIn ? { ok: true, note: `This replaces what ${keyLabel(press.code)} does by default (${ACTION_LABELS[builtIn].toLowerCase()}).` } : { ok: true };
}

/** Binds `code` to `action`; `null` removes the binding (and the whole map once it is empty). */
export function setKeybinding(doc: SiteDocument, sceneId: string, code: string, action: SceneAction | null): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  const { [code]: _old, ...rest } = scene.keybindings ?? {};
  const keybindings = action === null ? rest : { ...rest, [code]: action };
  return Object.keys(keybindings).length === 0 ? withoutField(doc, sceneId, 'keybindings') : updateScene(doc, sceneId, { keybindings });
}
