/**
 * @fileoverview 3D scenes (the document's `scenes`) and their hotspots.
 *
 * Every helper is pure and returns a new document; none of them validate. A scene whose model asset is missing, or a
 * hotspot far outside its model, is not invalid: the renderer shows what it can with a warning, and
 * `getSceneReferenceIssues` lists such problems for an editor to show.
 */

import type { AssetRef, Hotspot, Scene3D, SiteDocument, Vec3 } from '@portfolio-blog/schema-ts';
import { createUniqueId } from './ids.js';
import { pointer } from './pointer.js';

/** One problem with a scene's references, with a JSON pointer to the value. */
export interface SceneReferenceIssue {
  path: string;
  message: string;
  sceneId: string;
}

/** How far outside its model's bounds a hotspot may sit, as a fraction of the bounds' size. */
const BOUNDS_MARGIN = 0.1;

export function getScene(doc: SiteDocument, id: string): Scene3D | undefined {
  return Object.hasOwn(doc.scenes, id) ? doc.scenes[id] : undefined;
}

function getAsset(doc: SiteDocument, id: string): AssetRef | undefined {
  return Object.hasOwn(doc.assets, id) ? doc.assets[id] : undefined;
}

/** Whether `position` is inside `bounds` grown by {@link BOUNDS_MARGIN} of its size on each side. */
function nearBounds(position: Vec3, bounds: { min: Vec3; max: Vec3 }): boolean {
  return position.every((value, axis) => {
    const margin = (bounds.max[axis]! - bounds.min[axis]!) * BOUNDS_MARGIN;
    return value >= bounds.min[axis]! - margin && value <= bounds.max[axis]! + margin;
  });
}

function limitIssues(scene: Scene3D, key: string): SceneReferenceIssue[] {
  const limits = scene.camera.limits;
  if (!limits) return [];
  const issues: SceneReferenceIssue[] = [];
  const at = (field: string) => pointer('scenes', key, 'camera', 'limits', field);
  if (limits.minDistance > limits.maxDistance) issues.push({ path: at('maxDistance'), message: 'is less than minDistance', sceneId: key });
  if (limits.minPolar > limits.maxPolar) issues.push({ path: at('maxPolar'), message: 'is less than minPolar', sceneId: key });
  return issues;
}

/** Problems with one scene's model, poster and hotspots. */
function sceneIssues(doc: SiteDocument, key: string, scene: Scene3D): SceneReferenceIssue[] {
  const issues: SceneReferenceIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message, sceneId: key });
  const model = getAsset(doc, scene.modelAssetId);
  if (!model) issue(pointer('scenes', key, 'modelAssetId'), `asset "${scene.modelAssetId}" does not exist`);
  else if (model.type !== 'model') issue(pointer('scenes', key, 'modelAssetId'), `asset "${scene.modelAssetId}" is not a model`);
  if (scene.posterAssetId !== undefined) {
    const poster = getAsset(doc, scene.posterAssetId);
    if (!poster) issue(pointer('scenes', key, 'posterAssetId'), `asset "${scene.posterAssetId}" does not exist`);
    else if (poster.type !== 'image') issue(pointer('scenes', key, 'posterAssetId'), `asset "${scene.posterAssetId}" is not an image`);
  }
  const seen = new Set<string>();
  (scene.hotspots ?? []).forEach((hotspot, index) => {
    if (seen.has(hotspot.id)) issue(pointer('scenes', key, 'hotspots', String(index), 'id'), `id "${hotspot.id}" is used by another hotspot`);
    seen.add(hotspot.id);
    const bounds = model?.model?.bounds;
    if (bounds && !nearBounds(hotspot.position, bounds)) {
      issue(pointer('scenes', key, 'hotspots', String(index), 'position'), 'is outside the model');
    }
  });
  issues.push(...limitIssues(scene, key));
  return issues;
}

/**
 * Every scene reference that does not hold, in scene id order: a missing model or poster asset, or one of the wrong
 * type; hotspot ids used twice; hotspots outside the model's bounds grown by 10%; limits whose minimum is above their
 * maximum; and `model3d` nodes naming a scene the document does not have (`sceneId` is then the missing id). None of
 * these make the document invalid; they are for an editor to point out.
 */
export function getSceneReferenceIssues(doc: SiteDocument): SceneReferenceIssue[] {
  const issues = Object.keys(doc.scenes).sort().flatMap((key) => sceneIssues(doc, key, doc.scenes[key]!));
  for (const key of Object.keys(doc.nodes).sort()) {
    const node = doc.nodes[key]!;
    const sceneId = node.type === 'model3d' ? node.properties?.sceneId : undefined;
    if (typeof sceneId === 'string' && !getScene(doc, sceneId)) {
      issues.push({ path: pointer('nodes', key, 'properties', 'sceneId'), message: `scene "${sceneId}" does not exist`, sceneId });
    }
  }
  return issues;
}

/** The scenes that use an asset, as their model or their poster, in id order. */
export function scenesUsingAsset(doc: SiteDocument, assetId: string): string[] {
  return Object.keys(doc.scenes)
    .sort()
    .filter((key) => doc.scenes[key]!.modelAssetId === assetId || doc.scenes[key]!.posterAssetId === assetId);
}

/** Adds a scene showing the model asset, with a perspective camera fitted to the model and no hotspots. */
export function addScene(doc: SiteDocument, modelAssetId: string): { document: SiteDocument; scene: Scene3D } {
  const id = createUniqueId('scene', (candidate) => Object.hasOwn(doc.scenes, candidate));
  const scene: Scene3D = { id, modelAssetId, camera: { type: 'perspective' }, hotspots: [] };
  return { document: { ...doc, scenes: { ...doc.scenes, [id]: scene } }, scene };
}

/** Changes fields of a scene. An unknown scene leaves the document as it is. */
export function updateScene(doc: SiteDocument, id: string, patch: Partial<Omit<Scene3D, 'id'>>): SiteDocument {
  const scene = getScene(doc, id);
  if (!scene) return doc;
  return { ...doc, scenes: { ...doc.scenes, [id]: { ...scene, ...patch, id } } };
}

/** The scene with its hotspots replaced by `change(hotspots)`. */
function withHotspots(doc: SiteDocument, sceneId: string, change: (hotspots: Hotspot[]) => Hotspot[]): SiteDocument {
  const scene = getScene(doc, sceneId);
  if (!scene) return doc;
  return updateScene(doc, sceneId, { hotspots: change([...(scene.hotspots ?? [])]) });
}

/** Adds a hotspot at the end of the scene's list (and so of its tab order), with a new id. */
export function addHotspot(
  doc: SiteDocument,
  sceneId: string,
  hotspot: Omit<Hotspot, 'id'>,
): { document: SiteDocument; hotspot: Hotspot | undefined } {
  const scene = getScene(doc, sceneId);
  if (!scene) return { document: doc, hotspot: undefined };
  const taken = new Set((scene.hotspots ?? []).map((h) => h.id));
  const added: Hotspot = { ...hotspot, id: createUniqueId('hotspot', (candidate) => taken.has(candidate)) };
  return { document: withHotspots(doc, sceneId, (hotspots) => [...hotspots, added]), hotspot: added };
}

/** Changes fields of a hotspot. */
export function updateHotspot(doc: SiteDocument, sceneId: string, hotspotId: string, patch: Partial<Omit<Hotspot, 'id'>>): SiteDocument {
  return withHotspots(doc, sceneId, (hotspots) => hotspots.map((h) => (h.id === hotspotId ? ({ ...h, ...patch, id: h.id } as Hotspot) : h)));
}

/** Puts a hotspot at a new point on the model, with the surface's normal there if known. */
export function moveHotspot(doc: SiteDocument, sceneId: string, hotspotId: string, position: Vec3, normal?: Vec3): SiteDocument {
  return withHotspots(doc, sceneId, (hotspots) =>
    hotspots.map((h) => {
      if (h.id !== hotspotId) return h;
      const { normal: _old, ...rest } = h;
      return normal ? { ...rest, position, normal } : { ...rest, position };
    }),
  );
}

export function removeHotspot(doc: SiteDocument, sceneId: string, hotspotId: string): SiteDocument {
  return withHotspots(doc, sceneId, (hotspots) => hotspots.filter((h) => h.id !== hotspotId));
}

/** Moves a hotspot to `index` in the list, which is the tab order; the index is clamped to the list. */
export function reorderHotspot(doc: SiteDocument, sceneId: string, hotspotId: string, index: number): SiteDocument {
  return withHotspots(doc, sceneId, (hotspots) => {
    const from = hotspots.findIndex((h) => h.id === hotspotId);
    if (from < 0) return hotspots;
    const [moved] = hotspots.splice(from, 1);
    hotspots.splice(Math.max(0, Math.min(hotspots.length, Math.trunc(index))), 0, moved!);
    return hotspots;
  });
}
