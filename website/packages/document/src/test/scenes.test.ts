import type { AssetRef, Scene3D, SiteDocument } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import {
  addHotspot,
  addScene,
  createEmptyDocument,
  getDocumentErrors,
  getSceneReferenceIssues,
  migrateDocument,
  moveHotspot,
  removeHotspot,
  reorderHotspot,
  scenesUsingAsset,
  updateHotspot,
  updateScene,
} from '../index';

const model: AssetRef = {
  id: 'chair',
  type: 'model',
  url: 'https://assets.example.com/files/chair.3f9a1c2b7d4e.glb',
  mimeType: 'model/gltf-binary',
  model: {
    file: 'chair.3f9a1c2b7d4e.glb',
    bytes: 1200,
    sha256: '3f9a1c2b7d4e'.padEnd(64, '0'),
    triangles: 12,
    vertices: 24,
    textures: 0,
    bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
    extensions: [],
  },
};

const poster: AssetRef = { id: 'chair-poster', type: 'image', url: 'https://assets.example.com/files/chair.jpg' };

function sceneDoc(scene: Partial<Scene3D> = {}): SiteDocument {
  const doc = createEmptyDocument();
  doc.assets = { chair: model, 'chair-poster': poster };
  doc.scenes.s1 = {
    id: 's1',
    modelAssetId: 'chair',
    posterAssetId: 'chair-poster',
    description: 'A chair.',
    camera: { type: 'perspective', fov: 45, limits: { minDistance: 1, maxDistance: 10, minPolar: 10, maxPolar: 90, pan: false, zoom: true } },
    controls: { autoRotate: true, autoRotateSpeed: 20, damping: 0.4, load: 'visible' },
    hotspots: [
      { id: 'seat', type: 'info', label: 'Seat', description: 'Oak.', position: [0, 1, 0], normal: [0, 1, 0] },
      { id: 'maker', type: 'link', label: 'Maker', url: '/about', position: [0, 2, 0] },
      { id: 'back', type: 'navigation', label: 'Back', position: [0, 1.5, -1], view: { azimuth: 180, polar: 80, distance: 4, target: [0, 1, 0] } },
      { id: 'spin', type: 'button', label: 'Spin', position: [1, 1, 0], action: { type: 'dispatch', name: 'chair-spin' } },
    ],
    keybindings: { KeyA: 'orbitLeft', BracketLeft: 'zoomOut' },
    ...scene,
  };
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  doc.nodes.m = { id: 'm', type: 'model3d', parentId: 'home', properties: { sceneId: 's1', label: 'A chair' } };
  return doc;
}

const errorPaths = (doc: unknown) => getDocumentErrors(doc).map((issue) => issue.path);

describe('scenes in the schema', () => {
  it('accepts a full scene, a model asset and a model3d node', () => {
    expect(getDocumentErrors(sceneDoc())).toEqual([]);
  });

  it.each([
    ['a model URL in place of an asset', { modelUrl: 'https://x.example/a.glb' }, ''],
    ['more than 32 hotspots', { hotspots: Array.from({ length: 33 }, (_, i) => ({ id: `h${i}`, type: 'info' as const, label: 'x', position: [0, 0, 0] as [number, number, number] })) }, '/scenes/s1/hotspots'],
    ['a coordinate beyond 1e6', { camera: { type: 'perspective' as const, position: [2e6, 0, 0] as [number, number, number] } }, '/scenes/s1/camera/position/0'],
    ['a long description', { description: 'x'.repeat(1001) }, '/scenes/s1/description'],
    ['an auto-rotation faster than 90°/s', { controls: { autoRotate: true, autoRotateSpeed: 91, damping: 0, load: 'visible' as const } }, '/scenes/s1/controls/autoRotateSpeed'],
    ['a reserved key', { keybindings: { Tab: 'reset' } }, '/scenes/s1/keybindings'],
    ['an unknown action', { keybindings: { KeyQ: 'explode' } }, '/scenes/s1/keybindings/KeyQ'],
    ['a polar limit past 180', { camera: { type: 'perspective' as const, limits: { minDistance: 1, maxDistance: 2, minPolar: 0, maxPolar: 200, pan: true, zoom: true } } }, '/scenes/s1/camera/limits/maxPolar'],
    ['a zero min distance', { camera: { type: 'perspective' as const, limits: { minDistance: 0, maxDistance: 2, minPolar: 0, maxPolar: 90, pan: true, zoom: true } } }, '/scenes/s1/camera/limits/minDistance'],
  ])('rejects %s', (_label, scene, path) => {
    const paths = errorPaths(sceneDoc(scene as Partial<Scene3D>));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.some((p) => p.startsWith(path))).toBe(true);
  });

  it.each([
    ['a link without a URL', { id: 'x', type: 'link', label: 'x', position: [0, 0, 0] }],
    ['a navigation without a view', { id: 'x', type: 'navigation', label: 'x', position: [0, 0, 0] }],
    ['a button without an action', { id: 'x', type: 'button', label: 'x', position: [0, 0, 0] }],
    ['a button running script', { id: 'x', type: 'button', label: 'x', position: [0, 0, 0], action: { type: 'eval', code: 'alert(1)' } }],
    ['a dispatch with a bad name', { id: 'x', type: 'button', label: 'x', position: [0, 0, 0], action: { type: 'dispatch', name: 'Bad Name' } }],
    ['an empty label', { id: 'x', type: 'info', label: '', position: [0, 0, 0] }],
    ['an id with spaces', { id: 'a b', type: 'info', label: 'x', position: [0, 0, 0] }],
  ])('rejects a hotspot with %s', (_label, hotspot) => {
    expect(errorPaths(sceneDoc({ hotspots: [hotspot] as Scene3D['hotspots'] }))).not.toEqual([]);
  });

  it('accepts a scene without a model and a model3d node without a scene, but not one without a label', () => {
    const unfinished = sceneDoc({ modelAssetId: undefined });
    delete unfinished.scenes.s1!.modelAssetId;
    unfinished.nodes.m!.properties = { label: 'A chair' };
    expect(getDocumentErrors(unfinished)).toEqual([]);
    unfinished.nodes.m!.properties = { sceneId: 's1' };
    expect(errorPaths(unfinished)).toContain('/nodes/m/properties');
  });

  it('accepts relative asset URLs, leaving unsafe ones for the renderer to drop', () => {
    for (const url of ['/models/chair.glb', 'models/chair.glb', 'javascript:alert(1)']) {
      const doc = sceneDoc();
      doc.assets.chair = { id: 'chair', type: 'model', url };
      expect(getDocumentErrors(doc), url).toEqual([]);
    }
  });

  it('rejects a model asset with a malformed file name', () => {
    const doc = sceneDoc();
    doc.nodes.m!.properties = { label: 'A chair' };
    expect(errorPaths(doc)).toEqual([]);
    const bad = sceneDoc();
    bad.assets.chair = { ...model, model: { ...model.model!, file: 'chair.glb' } };
    expect(errorPaths(bad)).toContain('/assets/chair/model/file');
  });
});

describe('scene lighting', () => {
  const lit = (lighting: unknown) => sceneDoc({ lighting: lighting as Scene3D['lighting'] });
  const sun = { intensity: 3, position: [0, 5, 5], direction: [0, -1, -1] };

  it('accepts lights within range and rejects ones beyond it', () => {
    expect(getDocumentErrors(lit({ ambient: 0.5, directional: sun, pointLights: [{ id: 'p', intensity: 40, position: [1, 1, 1] }] }))).toEqual([]);
    expect(errorPaths(lit({ ambient: -1 }))).toContain('/scenes/s1/lighting/ambient');
    expect(errorPaths(lit({ directional: { ...sun, intensity: 101 } }))).toContain('/scenes/s1/lighting/directional/intensity');
    const nine = Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, intensity: 1, position: [0, 0, 0] }));
    expect(errorPaths(lit({ pointLights: nine }))).toContain('/scenes/s1/lighting/pointLights');
  });

  it('reports a rig that lights nothing, but not an empty one, which keeps the defaults', () => {
    expect(getSceneReferenceIssues(lit({ ambient: 0 }))).toEqual([{ path: '/scenes/s1/lighting', message: 'scene has no light', sceneId: 's1' }]);
    expect(getSceneReferenceIssues(lit({ directional: { ...sun, intensity: 0 } }))).toHaveLength(1);
    expect(getSceneReferenceIssues(lit({}))).toEqual([]);
    expect(getSceneReferenceIssues(lit({ ambient: 0, pointLights: [{ id: 'p', intensity: 2, position: [0, 0, 0] }] }))).toEqual([]);
  });
});

describe('scene reference issues', () => {
  it('finds nothing wrong with a consistent scene', () => {
    expect(getSceneReferenceIssues(sceneDoc())).toEqual([]);
  });

  it('reports missing and mistyped assets, repeated ids, stray hotspots, crossed limits and missing scenes', () => {
    const doc = sceneDoc({
      modelAssetId: 'chair-poster',
      posterAssetId: 'nope',
      camera: { type: 'perspective', limits: { minDistance: 5, maxDistance: 1, minPolar: 90, maxPolar: 10, pan: true, zoom: true } },
      hotspots: [
        { id: 'a', type: 'info', label: 'a', position: [0, 0, 0] },
        { id: 'a', type: 'info', label: 'b', position: [0, 0, 0] },
      ],
    });
    doc.nodes.other = { id: 'other', type: 'model3d', parentId: 'home', properties: { sceneId: 'gone', label: 'x' } };
    doc.nodes.waiting = { id: 'waiting', type: 'model3d', parentId: 'home', properties: { label: 'x' } };
    expect(getSceneReferenceIssues(doc).map(({ path, message }) => `${path}: ${message}`)).toEqual([
      '/scenes/s1/modelAssetId: asset "chair-poster" is not a model',
      '/scenes/s1/posterAssetId: asset "nope" does not exist',
      '/scenes/s1/hotspots/1/id: id "a" is used by another hotspot',
      '/scenes/s1/camera/limits/maxDistance: is less than minDistance',
      '/scenes/s1/camera/limits/maxPolar: is less than minPolar',
      '/nodes/other/properties/sceneId: scene "gone" does not exist',
      '/nodes/waiting/properties/sceneId: 3D element has no scene',
    ]);
    const unfinished = sceneDoc();
    delete unfinished.scenes.s1!.modelAssetId;
    expect(getSceneReferenceIssues(unfinished)).toEqual([{ path: '/scenes/s1/modelAssetId', message: 'scene has no model', sceneId: 's1' }]);
  });

  it('allows hotspots up to 10% outside the model, and no further', () => {
    const near = sceneDoc({ hotspots: [{ id: 'n', type: 'info', label: 'n', position: [1.2, 2.2, 0] }] });
    expect(getSceneReferenceIssues(near)).toEqual([]);
    const far = sceneDoc({ hotspots: [{ id: 'f', type: 'info', label: 'f', position: [1.25, 1, 0] }] });
    expect(getSceneReferenceIssues(far)).toEqual([{ path: '/scenes/s1/hotspots/0/position', message: 'is outside the model', sceneId: 's1' }]);
  });
});

describe('scene helpers', () => {
  it('adds a scene and hotspots, and changes, moves, reorders and removes them', () => {
    const start = createEmptyDocument();
    start.assets.chair = model;
    const { document, scene } = addScene(start, 'chair');
    expect(scene).toEqual({ id: scene.id, modelAssetId: 'chair', camera: { type: 'perspective' }, hotspots: [] });
    expect(addScene(start).scene).toEqual({ id: expect.any(String), camera: { type: 'perspective' }, hotspots: [] });
    expect(start.scenes).toEqual({});
    let doc = updateScene(document, scene.id, { description: 'Chair' });
    const first = addHotspot(doc, scene.id, { type: 'info', label: 'One', position: [0, 0, 0] });
    const second = addHotspot(first.document, scene.id, { type: 'info', label: 'Two', position: [0, 1, 0], normal: [0, 1, 0] });
    doc = second.document;
    expect(first.hotspot!.id).not.toBe(second.hotspot!.id);
    doc = updateHotspot(doc, scene.id, first.hotspot!.id, { label: 'Uno' });
    doc = moveHotspot(doc, scene.id, second.hotspot!.id, [1, 1, 1]);
    doc = reorderHotspot(doc, scene.id, second.hotspot!.id, 0);
    expect(doc.scenes[scene.id]!.hotspots!.map((h) => [h.label, h.position, h.normal])).toEqual([
      ['Two', [1, 1, 1], undefined],
      ['Uno', [0, 0, 0], undefined],
    ]);
    expect(doc.scenes[scene.id]!.description).toBe('Chair');
    doc = removeHotspot(doc, scene.id, first.hotspot!.id);
    expect(doc.scenes[scene.id]!.hotspots).toHaveLength(1);
    expect(getDocumentErrors(doc)).toEqual([]);
    expect(addHotspot(doc, 'nope', { type: 'info', label: 'x', position: [0, 0, 0] }).hotspot).toBeUndefined();
    expect(updateScene(doc, 'nope', { description: 'x' })).toBe(doc);
  });

  it('lists the scenes using an asset as model or poster', () => {
    const doc = sceneDoc();
    expect(scenesUsingAsset(doc, 'chair')).toEqual(['s1']);
    expect(scenesUsingAsset(doc, 'chair-poster')).toEqual(['s1']);
    expect(scenesUsingAsset(doc, 'other')).toEqual([]);
  });
});

describe('version 8 to 9: scenes reference a model asset and are checked', () => {
  const v8 = (scenes: Record<string, unknown>, nodes: Record<string, unknown> = {}, assets: Record<string, unknown> = {}) => ({
    ...createEmptyDocument(),
    schemaVersion: 8,
    pages: { home: { id: 'home', route: '/', title: 'Home' } },
    scenes,
    nodes,
    assets,
  });

  it('turns a model URL into an unbundled model asset and keeps a valid scene', () => {
    const doc = migrateDocument(v8(
      {
        s1: {
          id: 's1',
          modelUrl: 'https://cdn.example.com/chair.glb',
          camera: { type: 'perspective', fov: 50, position: [0, 1, 5] },
          hotspots: [{ id: 'a', type: 'info', label: 'Seat', position: [0, 1, 0] }],
          keybindings: { KeyA: 'orbitLeft' },
          extra: true,
        },
      },
      { m: { id: 'm', type: 'model3d', parentId: 'home', properties: { sceneId: 's1', label: 'Chair' } } },
      { 'model-s1': { id: 'model-s1', type: 'image', url: 'https://cdn.example.com/taken.png' } },
    ));
    expect(doc).not.toBeNull();
    const scene = doc!.scenes.s1!;
    expect(scene).toEqual({
      id: 's1',
      modelAssetId: scene.modelAssetId,
      camera: { type: 'perspective', fov: 50, position: [0, 1, 5] },
      hotspots: [{ id: 'a', type: 'info', label: 'Seat', position: [0, 1, 0] }],
      keybindings: { KeyA: 'orbitLeft' },
    });
    // model-s1 was taken, so the new asset gets a unique id after it.
    expect(scene.modelAssetId).toMatch(/^model-s1-[a-z0-9]{6}$/);
    expect(doc!.assets[scene.modelAssetId!]).toEqual({ id: scene.modelAssetId, type: 'model', url: 'https://cdn.example.com/chair.glb' });
  });

  it('clamps lights, keeps the first 8 point lights and drops only malformed ones', () => {
    const doc = migrateDocument(v8({
      s: {
        id: 's', modelUrl: '/m.glb', camera: { type: 'perspective' },
        lighting: {
          ambient: 500,
          directional: { intensity: -3, position: [0, 9e9, 0], direction: [0, 0, 0] },
          pointLights: [
            { id: 'bad', intensity: 'bright', position: [0, 0, 0] },
            ...Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, intensity: 200, position: [i, 0, 0] })),
          ],
          extra: true,
        },
      },
      t: { id: 't', modelUrl: '/m.glb', camera: { type: 'perspective' }, lighting: { directional: { intensity: 2, position: [0, 1, 0], direction: [0, -1, 0] } } },
      u: { id: 'u', modelUrl: '/m.glb', camera: { type: 'perspective' }, lighting: { pointLights: 'none' } },
    }));
    expect(doc).not.toBeNull();
    const lighting = doc!.scenes.s!.lighting!;
    expect(lighting.ambient).toBe(100);
    expect(lighting.directional).toBeUndefined();
    expect(lighting.pointLights!.map((p) => [p.id, p.intensity])).toEqual(Array.from({ length: 8 }, (_, i) => [`p${i}`, 100]));
    expect(doc!.scenes.t!.lighting).toEqual({ directional: { intensity: 2, position: [0, 1, 0], direction: [0, -1, 0] } });
    expect(doc!.scenes.u!.lighting).toBeUndefined();
  });

  it('treats an empty model URL as no model', () => {
    const doc = migrateDocument(v8({
      a: { id: 'a', modelUrl: '', camera: { type: 'perspective' } },
      b: { id: 'b', modelUrl: '   ', camera: { type: 'perspective' } },
    }));
    expect(doc).not.toBeNull();
    expect(doc!.scenes.a).toEqual({ id: 'a', camera: { type: 'perspective' }, hotspots: [] });
    expect(doc!.scenes.b).toEqual({ id: 'b', camera: { type: 'perspective' }, hotspots: [] });
    expect(doc!.assets).toEqual({});
  });

  it('keeps relative model URLs', () => {
    const doc = migrateDocument(v8({
      a: { id: 'a', modelUrl: '/models/cube.glb', camera: { type: 'perspective' }, hotspots: [{ id: 'h', type: 'info', label: 'Top', position: [0, 1, 0] }] },
      b: { id: 'b', modelUrl: 'models/cube.glb', camera: { type: 'orthographic' } },
    }));
    expect(doc).not.toBeNull();
    expect(doc!.assets['model-a']).toEqual({ id: 'model-a', type: 'model', url: '/models/cube.glb' });
    expect(doc!.assets['model-b']).toEqual({ id: 'model-b', type: 'model', url: 'models/cube.glb' });
    expect(doc!.scenes.a!.hotspots).toHaveLength(1);
    expect(doc!.scenes.b!.camera.type).toBe('orthographic');
  });

  it('makes hotspots valid: bad actions frame, links without URLs and navigations without views become info', () => {
    const doc = migrateDocument(v8({
      s1: {
        id: 's1',
        modelUrl: 'https://cdn.example.com/chair.glb',
        camera: { type: 'fisheye', fov: 500, position: [9e9, 0, -9e9] },
        hotspots: [
          { id: 'b', type: 'button', label: 'Go', position: [0, 0, 0], action: { run: 'alert(1)' } },
          { id: 'c', type: 'button', label: '', position: [0, 0, 0] },
          { id: 'l', type: 'link', label: 'Link', position: [0, 0, 0] },
          { id: 'n', type: 'navigation', label: 'Nav', position: [0, 0, 0] },
          { id: 'b', type: 'info', label: 'Dup', position: [5e6, 0, 0] },
          { id: 'x y', type: 'info', label: 'Spaced', position: [0, 0, 0] },
          { id: 'bad', type: 'info', label: 'No position' },
          { id: 'half', type: 'info', label: 'Half a position', position: [3, 'x', -2e7] },
        ],
        keybindings: { Tab: 'reset', KeyQ: 'explode', KeyW: 'orbitUp', 'Ctrl+K': 'reset' },
      },
    }));
    expect(doc).not.toBeNull();
    const scene = doc!.scenes.s1!;
    expect(scene.camera).toEqual({ type: 'perspective', position: [1e6, 0, -1e6] });
    const hotspots = scene.hotspots!;
    expect(hotspots.map((h) => [h.type, h.label, 'action' in h ? h.action : undefined])).toEqual([
      ['button', 'Go', { type: 'frame' }],
      ['button', 'Hotspot', { type: 'frame' }],
      ['info', 'Link', undefined],
      ['info', 'Nav', undefined],
      ['info', 'Dup', undefined],
      ['info', 'Spaced', undefined],
      ['info', 'No position', undefined],
      ['info', 'Half a position', undefined],
    ]);
    expect(hotspots[6]!.position).toEqual([0, 0, 0]);
    expect(hotspots[7]!.position).toEqual([3, 0, -1e6]);
    expect(hotspots[4]!.id).not.toBe('b');
    expect(hotspots[4]!.position).toEqual([1e6, 0, 0]);
    expect(hotspots[5]!.id).toBe('x-y');
    expect(scene.keybindings).toEqual({ KeyW: 'orbitUp' });
  });

  it('keeps a scene with no model, and a model3d node without a scene, labelled', () => {
    const doc = migrateDocument(v8(
      { empty: { id: 'empty', camera: { type: 'perspective' }, hotspots: [{ id: 'h', type: 'link', label: 'Shop', url: '/shop', position: [0, 0, 0] }] } },
      {
        a: { id: 'a', type: 'model3d', parentId: 'home', properties: { sceneId: 7 } },
        b: { id: 'b', type: 'model3d', parentId: 'home', properties: { sceneId: 'empty', label: '' } },
        c: { id: 'c', type: 'model3d', parentId: 'home', name: 'Chair', properties: {} },
      },
    ));
    expect(doc).not.toBeNull();
    expect(doc!.scenes.empty).toEqual({
      id: 'empty', camera: { type: 'perspective' },
      hotspots: [{ id: 'h', type: 'link', label: 'Shop', url: '/shop', position: [0, 0, 0] }],
    });
    expect(doc!.nodes.a).toMatchObject({ type: 'model3d', properties: { label: '3D model' } });
    expect(doc!.nodes.a!.properties).not.toHaveProperty('sceneId');
    expect(doc!.nodes.b!.properties).toEqual({ sceneId: 'empty', label: '3D model' });
    expect(doc!.nodes.c!.properties).toEqual({ label: 'Chair' });
  });
});
