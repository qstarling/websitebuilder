import { createEmptyDocument, getDocumentErrors, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { SCENE_ACTIONS as RUNTIME_ACTIONS, type CameraState } from '@portfolio-blog/scene-runtime/editor';
import { loadEditorSceneInteractionSync } from '@portfolio-blog/scene-runtime/editor/node';
import { describe, expect, it } from 'vitest';
import {
  ACTION_LABELS,
  MAX_POINT_LIGHTS,
  actionOfType,
  addPointLight,
  checkKey,
  clearStartView,
  describeModel,
  describeSceneIssue,
  newScene,
  eyePosition,
  initialLighting,
  initialLimits,
  keyLabel,
  nextHotspotLabel,
  patchControls,
  patchLighting,
  placeHotspot,
  placeModel,
  placePoster,
  removePointLight,
  removePoster,
  SCENE_ACTIONS,
  retypeHotspot,
  sceneOfNode,
  setCamera,
  setAzimuthRange,
  setDescription,
  setKeybinding,
  setLighting,
  setLimits,
  setStartView,
  showScene,
  sortHotspots,
  updatePointLight,
  viewOf,
} from './scene-editing';

const model = (id: string, file = 'chair.0123456789ab.glb'): AssetRef => ({
  id,
  type: 'model',
  url: `http://127.0.0.1:8787/files/${file}`,
  model: {
    file, bytes: 1000, sha256: '0'.repeat(64), triangles: 1204, vertices: 900, textures: 1,
    bounds: { min: [-1, 0, -1], max: [1, 2, 1] }, extensions: [],
  },
  metadata: { originalName: 'chair.glb' },
});
const poster: AssetRef = { id: 'img-1', type: 'image', url: 'http://127.0.0.1:8787/files/p.jpg' };

/** A page with one new 3D element, as the Add menu makes it: no scene yet. */
function withModel3d(): SiteDocument {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.m = { id: 'm', type: 'model3d', parentId: 'home', properties: { label: '3D model' } };
  return doc;
}

const valid = (doc: SiteDocument) => expect(getDocumentErrors(doc)).toEqual([]);

/** A document whose element shows a scene with a model. */
function withScene(): { doc: SiteDocument; sceneId: string } {
  const doc = placeModel(withModel3d(), 'm', model('mdl-a'));
  return { doc, sceneId: String(doc.nodes.m!.properties!.sceneId) };
}

describe('models and scenes', () => {
  it('makes a scene for a placeholder element from its first model', () => {
    const { doc, sceneId } = withScene();
    expect(sceneId).not.toBe('');
    expect(doc.scenes[sceneId]).toMatchObject({ modelAssetId: 'mdl-a', camera: { type: 'perspective' }, hotspots: [] });
    expect(sceneOfNode(doc, doc.nodes.m)?.id).toBe(sceneId);
    valid(doc);
  });

  it('replaces the model of an existing scene, forgetting a start view chosen for the old one', () => {
    const { doc, sceneId } = withScene();
    const posed = setStartView(doc, sceneId, { projection: 'perspective', target: [0, 1, 0], azimuth: 0, polar: 90, radius: 3, zoom: 1 } as CameraState);
    const next = placeModel(posed, 'm', model('mdl-b', 'lamp.0123456789ab.glb'));
    expect(Object.keys(next.scenes)).toEqual([sceneId]);
    expect(next.scenes[sceneId]).toMatchObject({ modelAssetId: 'mdl-b', camera: { type: 'perspective' } });
    expect(next.scenes[sceneId]!.camera.position).toBeUndefined();
  });

  it('switches the scene an element shows, and ignores a scene that does not exist', () => {
    const { doc } = withScene();
    const second = placeModel({ ...doc, nodes: { ...doc.nodes, n: { ...doc.nodes.m!, id: 'n', properties: { label: 'x' } } } }, 'n', model('mdl-b'));
    const otherId = String(second.nodes.n!.properties!.sceneId);
    expect(showScene(second, 'm', otherId).nodes.m!.properties!.sceneId).toBe(otherId);
    expect(showScene(second, 'm', 'nope')).toBe(second);
  });

  it('sets and removes the poster and description', () => {
    const { doc, sceneId } = withScene();
    const withPoster = placePoster(doc, sceneId, poster);
    expect(withPoster.scenes[sceneId]!.posterAssetId).toBe('img-1');
    expect(withPoster.assets['img-1']).toEqual(poster);
    expect(removePoster(withPoster, sceneId).scenes[sceneId]!.posterAssetId).toBeUndefined();
    const described = setDescription(doc, sceneId, 'An oak chair');
    expect(described.scenes[sceneId]!.description).toBe('An oak chair');
    expect('description' in setDescription(described, sceneId, '').scenes[sceneId]!).toBe(false);
  });

  it('starts a scene with no model for an element, which a model then fills', () => {
    const started = newScene(withModel3d(), 'm');
    const sceneId = String(started.nodes.m!.properties!.sceneId);
    expect(started.scenes[sceneId]).toEqual({ id: sceneId, camera: { type: 'perspective' }, hotspots: [] });
    valid(started);
    const posed = setCamera(started, sceneId, { fov: 30 });
    const filled = placeModel(posed, 'm', model('mdl-a'));
    expect(filled.scenes[sceneId]).toMatchObject({ modelAssetId: 'mdl-a', camera: { type: 'perspective', fov: 30 } });
  });

  it('describes reference issues by the part of the scene they are about', () => {
    const { doc, sceneId } = withScene();
    const scene = placeHotspot(doc, sceneId, [9, 9, 9], undefined).document.scenes[sceneId];
    expect(describeSceneIssue({ path: `/scenes/${sceneId}/hotspots/0/position`, message: 'is outside the model' }, scene)).toBe('Hotspot “Hotspot 1”: is outside the model.');
    expect(describeSceneIssue({ path: `/scenes/${sceneId}/modelAssetId`, message: 'scene has no model' }, scene)).toBe('Model: scene has no model.');
    expect(describeSceneIssue({ path: '/nodes/m/properties', message: '3D element has no scene' }, scene)).toBe('3D element has no scene.');
  });

  it('describes a model asset', () => {
    expect(describeModel(model('mdl-a'))).toBe('chair.glb · 1,204 triangles · 1 texture');
    expect(describeModel({ id: 'model-x', type: 'model', url: 'https://x/y.glb' })).toBe('model-x · not processed by the asset pipeline');
  });
});

describe('the camera', () => {
  const interaction = loadEditorSceneInteractionSync();
  const bounds = { min: [-1, 0, -1] as [number, number, number], max: [1, 2, 1] as [number, number, number] };
  const viewport = { w: 800, h: 600 };

  it('places the eye as the scene module does', () => {
    const state = interaction.init({ camera: { type: 'perspective' }, bounds, viewport });
    const pose = interaction.step({ state, dt: 0, viewport }).camera;
    eyePosition(state.target, state.azimuth, state.polar, state.radius).forEach((value, axis) => expect(value).toBeCloseTo(pose.position[axis]!, 9));
  });

  it.each(['perspective', 'orthographic'] as const)('saves a %s start view that the scene module reads back as the same view', (type) => {
    const { doc, sceneId } = withScene();
    const fitted = interaction.init({ camera: { type }, bounds, viewport });
    const moved = interaction.step({ state: fitted, input: { orbit: [40, -15], zoom: 0.3 }, dt: 0.1, options: { damping: 0, reducedMotion: true, autoRotate: false, autoRotateSpeed: 0 }, viewport }).state;
    const next = setStartView(setCamera(doc, sceneId, { type }), sceneId, moved);
    valid(next);
    const again = interaction.init({ camera: next.scenes[sceneId]!.camera, bounds, viewport });
    expect(again.azimuth).toBeCloseTo(moved.azimuth, 2);
    expect(again.polar).toBeCloseTo(moved.polar, 2);
    expect(viewOf(again).distance).toBeCloseTo(viewOf(moved).distance, 3);
    expect(clearStartView(next, sceneId).scenes[sceneId]!.camera).toEqual({ type });
  });

  it('gives a view with the azimuth within ±180', () => {
    const view = viewOf({ projection: 'perspective', target: [0, 0, 0], azimuth: 270, polar: 60, radius: 4, zoom: 1 } as CameraState);
    expect(view).toEqual({ azimuth: -90, polar: 60, distance: 4, target: [0, 0, 0] });
  });
});

describe('limits and controls', () => {
  it('starts limits from the model and keeps the azimuth range a pair', () => {
    const { doc, sceneId } = withScene();
    const limits = initialLimits(model('mdl-a').model!.bounds);
    expect(limits.minDistance).toBeLessThan(limits.maxDistance);
    let next = setLimits(doc, sceneId, limits);
    next = setAzimuthRange(next, sceneId, [-45, 45]);
    valid(next);
    expect(next.scenes[sceneId]!.camera.limits).toMatchObject({ minAzimuth: -45, maxAzimuth: 45 });
    next = setAzimuthRange(next, sceneId, null);
    expect(next.scenes[sceneId]!.camera.limits).toEqual(limits);
    expect(setLimits(next, sceneId, undefined).scenes[sceneId]!.camera.limits).toBeUndefined();
  });

  it('fills the controls from the defaults, with a speed when rotation is turned on', () => {
    const { doc, sceneId } = withScene();
    const next = patchControls(doc, sceneId, { autoRotate: true });
    expect(next.scenes[sceneId]!.controls).toEqual({ autoRotate: true, autoRotateSpeed: 15, damping: 0.5, load: 'visible' });
    valid(next);
  });
});

describe('lights', () => {
  it('starts the author’s rig like the defaults, with the sun above the model shining at it', () => {
    const rig = initialLighting({ min: [-1, 0, -1], max: [1, 2, 1] });
    expect(rig.ambient).toBe(1.5);
    expect(rig.directional!.intensity).toBe(2);
    expect(rig.directional!.position[1]).toBeGreaterThan(2);
    expect(rig.directional!.direction).toEqual([-3, -5, -4]);
  });

  it('adds, changes and removes point lights, up to eight, and goes back to the defaults', () => {
    const { doc, sceneId } = withScene();
    const bounds = model('mdl-a').model!.bounds;
    let next = setLighting(doc, sceneId, initialLighting(bounds));
    for (let i = 0; i < MAX_POINT_LIGHTS + 1; i += 1) next = addPointLight(next, sceneId, bounds);
    const lights = next.scenes[sceneId]!.lighting!.pointLights!;
    expect(lights.map((light) => light.id)).toEqual(['light-1', 'light-2', 'light-3', 'light-4', 'light-5', 'light-6', 'light-7', 'light-8']);
    expect(lights[0]!.position[1]).toBeGreaterThan(2);
    valid(next);
    next = updatePointLight(next, sceneId, 'light-2', { intensity: 40 });
    expect(next.scenes[sceneId]!.lighting!.pointLights![1]!.intensity).toBe(40);
    for (const light of lights) next = removePointLight(next, sceneId, light.id);
    expect('pointLights' in next.scenes[sceneId]!.lighting!).toBe(false);
    next = patchLighting(next, sceneId, { directional: undefined });
    expect(next.scenes[sceneId]!.lighting).toEqual({ ambient: 1.5 });
    expect('lighting' in setLighting(next, sceneId, undefined).scenes[sceneId]!).toBe(false);
  });
});

describe('hotspots', () => {
  it('places a hotspot with the next free label and rounded numbers', () => {
    const { doc, sceneId } = withScene();
    const placed = placeHotspot(doc, sceneId, [0.123456789, 1, 0], [0, 0.99999999, 0]);
    expect(placed.hotspot).toMatchObject({ label: 'Hotspot 1', type: 'info', position: [0.1235, 1, 0], normal: [0, 1, 0] });
    valid(placed.document);
    const scene = placed.document.scenes[sceneId]!;
    expect(nextHotspotLabel(scene)).toBe('Hotspot 2');
    expect(nextHotspotLabel({ ...scene, hotspots: [{ ...scene.hotspots![0]!, label: 'Hotspot 2' }] })).toBe('Hotspot 3');
  });

  it('gives a retyped hotspot what its type needs and drops what it does not', () => {
    const view = { azimuth: 10, polar: 80, distance: 3, target: [0, 1, 0] as [number, number, number] };
    const base = { id: 'h', position: [0, 0, 0] as [number, number, number], label: 'Seat', type: 'info' as const, description: 'Oak' };
    const link = retypeHotspot(base, 'link', view);
    expect(link).toEqual({ ...base, type: 'link', url: '/' });
    expect(retypeHotspot({ ...link, url: '/about' }, 'navigation', view)).toEqual({ ...base, type: 'navigation', view });
    expect(retypeHotspot(link, 'button', view)).toEqual({ ...base, type: 'button', action: { type: 'frame' } });
    expect(retypeHotspot({ ...link, type: 'link' }, 'info', view)).toEqual(base);
  });

  it('makes actions of each type, keeping what fits', () => {
    const view = { azimuth: 0, polar: 90, distance: 2, target: [0, 0, 0] as [number, number, number] };
    expect(actionOfType('setView', undefined, view)).toEqual({ type: 'setView', view });
    expect(actionOfType('dispatch', { type: 'dispatch', name: 'spin' }, view)).toEqual({ type: 'dispatch', name: 'spin' });
    expect(actionOfType('dispatch', undefined, view)).toEqual({ type: 'dispatch', name: 'hotspot-action' });
    expect(actionOfType('resetCamera', { type: 'frame' }, view)).toEqual({ type: 'resetCamera' });
  });

  it('sorts hotspots into the order given', () => {
    let { doc } = withScene();
    const sceneId = String(doc.nodes.m!.properties!.sceneId);
    for (let i = 0; i < 3; i += 1) doc = placeHotspot(doc, sceneId, [i, 0, 0], undefined).document;
    const ids = doc.scenes[sceneId]!.hotspots!.map((h) => h.id);
    const sorted = sortHotspots(doc, sceneId, [ids[2]!, ids[0]!, ids[1]!]);
    expect(sorted.scenes[sceneId]!.hotspots!.map((h) => h.id)).toEqual([ids[2], ids[0], ids[1]]);
  });
});

describe('keybindings', () => {
  const press = (code: string, mods: Partial<{ ctrl: boolean; alt: boolean; meta: boolean }> = {}) => ({ code, ctrl: false, alt: false, meta: false, ...mods });

  it.each(['Tab', 'Escape', 'Enter', 'NumpadEnter', 'Space'])('reserves %s', (code) => {
    expect(checkKey(press(code), {})).toEqual({ ok: false, message: expect.stringContaining('is reserved') });
  });

  it('reserves keys held with Ctrl, Alt or ⌘', () => {
    for (const mods of [{ ctrl: true }, { alt: true }, { meta: true }]) {
      expect(checkKey(press('KeyR', mods), {})).toEqual({ ok: false, message: expect.stringContaining('reserved for the browser') });
    }
  });

  it('refuses keys the schema does not allow, and keys already bound', () => {
    expect(checkKey(press('F5'), {})).toEqual({ ok: false, message: expect.stringContaining('cannot be bound') });
    expect(checkKey(press('KeyR'), { KeyR: 'reset' })).toEqual({ ok: false, message: 'R is already bound to “Reset the camera”. Remove that binding first.' });
  });

  it('allows a key with a default, saying what it replaces', () => {
    expect(checkKey(press('KeyR'), {})).toEqual({ ok: true });
    expect(checkKey(press('ArrowLeft'), {})).toEqual({ ok: true, note: 'This replaces what ← does by default (orbit left).' });
  });

  it('knows the same default keys as the scene module, for every key a binding can use', () => {
    const interaction = loadEditorSceneInteractionSync();
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `Key${c}`);
    const digits = [...'0123456789'].flatMap((d) => [`Digit${d}`, `Numpad${d}`]);
    const named = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Equal', 'Minus', 'NumpadAdd', 'NumpadSubtract', 'Home', 'End', 'PageUp', 'PageDown', 'BracketLeft', 'BracketRight'];
    let defaults = 0;
    for (const code of [...letters, ...digits, ...named]) {
      const check = checkKey(press(code), {});
      expect(check.ok).toBe(true);
      const { action } = interaction.resolveKey({ code, shift: false, alt: false, ctrl: false, meta: false });
      const note = check.ok ? check.note : undefined;
      if (action === null) expect(note).toBeUndefined();
      else {
        defaults += 1;
        expect(note).toContain(`(${ACTION_LABELS[action].toLowerCase()})`);
      }
    }
    expect(defaults).toBe(11);
  });

  it('lists the same actions as the scene module, in its order', () => {
    expect(SCENE_ACTIONS).toEqual([...RUNTIME_ACTIONS]);
  });

  it('labels keys as people read them', () => {
    expect(['KeyR', 'Digit1', 'Numpad4', 'ArrowUp', 'Equal', 'PageDown', 'End'].map(keyLabel)).toEqual(['R', '1', 'Numpad 4', '↑', '=', 'Page Down', 'End']);
  });

  it('adds and removes bindings, dropping the map once it is empty', () => {
    const { doc, sceneId } = withScene();
    const bound = setKeybinding(doc, sceneId, 'KeyR', 'toggleAutoRotate');
    expect(bound.scenes[sceneId]!.keybindings).toEqual({ KeyR: 'toggleAutoRotate' });
    valid(bound);
    expect('keybindings' in setKeybinding(bound, sceneId, 'KeyR', null).scenes[sceneId]!).toBe(false);
  });
});
