import type { AssetRef, Scene3D } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { renderHtmlDocument, renderPage, sceneLighting, type SceneData } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const model: AssetRef = {
  id: 'chair',
  type: 'model',
  url: 'https://assets.example.com/files/chair.3f9a1c2b7d4e.glb',
  model: {
    file: 'chair.3f9a1c2b7d4e.glb',
    bytes: 1200,
    sha256: '3f9a1c2b7d4e'.padEnd(64, '0'),
    triangles: 12,
    vertices: 24,
    textures: 0,
    bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
    extensions: [],
  },
};

const poster: AssetRef = {
  id: 'poster',
  type: 'image',
  url: 'https://assets.example.com/files/chair.jpg',
  mimeType: 'image/jpeg',
  width: 800,
  height: 600,
  variants: [
    { url: 'https://assets.example.com/files/chair-800w.0123456789ab.jpg', file: 'chair-800w.0123456789ab.jpg', mimeType: 'image/jpeg', width: 800, height: 600 },
    { url: 'https://assets.example.com/files/chair-800w.0123456789ac.avif', file: 'chair-800w.0123456789ac.avif', mimeType: 'image/avif', width: 800, height: 600 },
  ],
};

const scene: Scene3D = {
  id: 'chair-scene',
  modelAssetId: 'chair',
  posterAssetId: 'poster',
  description: 'An oak chair.\nTurn it with the arrow keys.',
  camera: { type: 'perspective', fov: 40, position: [0, 1, 4], limits: { minDistance: 1, maxDistance: 9, minPolar: 10, maxPolar: 100, pan: false, zoom: true } },
  controls: { autoRotate: true, autoRotateSpeed: 15, damping: 0.3, load: 'visible' },
  hotspots: [
    { id: 'maker', type: 'link', label: 'Maker', url: '/about', position: [0, 1, 0] },
    { id: 'shop', type: 'link', label: 'Shop', url: 'https://shop.example.com/chair', position: [0, 0.5, 0] },
    { id: 'seat', type: 'info', label: 'Seat <oak>', description: 'Solid & oiled.', position: [0, 0, 1], normal: [0, 0, 1] },
    { id: 'back', type: 'navigation', label: 'Back', position: [0, 1, -1], view: { azimuth: 180, polar: 80, distance: 4, target: [0, 0, 0] } },
    { id: 'spin', type: 'button', label: 'Spin', position: [1, 0, 0], action: { type: 'dispatch', name: 'chair-spin' } },
  ],
  keybindings: { KeyA: 'orbitLeft' },
};

function doc(change: (s: Scene3D) => Scene3D = (s) => s) {
  return makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: scene.id, label: 'Oak chair' } })], {
    scenes: { [scene.id]: change(structuredClone(scene)) },
    assets: { chair: model, poster },
  });
}

/** The scene's JSON from rendered HTML, as the viewer reads it. */
function data(html: string): SceneData {
  const json = /<script type="application\/json" class="pb-scene-data">(.*?)<\/script>/s.exec(html)![1]!;
  return JSON.parse(json) as SceneData;
}

describe('3D scenes', () => {
  it('renders a figure with the poster, the hotspot list, the data and the caption', () => {
    const { html, warnings, scenes, css } = renderPage(doc(), 'home', { sceneWasm: '/assets/scene-interaction.0123456789ab.wasm' });
    expect(warnings).toEqual([]);
    expect(scenes).toBe(true);
    expect(html).toContain(
      '<figure data-node-id="m" class="pb-node pb-model3d" data-pb-scene="chair-scene" data-pb-model="https://assets.example.com/files/chair.3f9a1c2b7d4e.glb" aria-label="Oak chair">'
      + '<div class="pb-scene-stage"><picture class="pb-scene-poster">'
      + '<source type="image/avif" srcset="https://assets.example.com/files/chair-800w.0123456789ac.avif 800w" sizes="100vw">'
      + '<img src="https://assets.example.com/files/chair-800w.0123456789ab.jpg" srcset="https://assets.example.com/files/chair-800w.0123456789ab.jpg 800w" sizes="100vw" width="800" height="600" alt="" loading="lazy" decoding="async">'
      + '</picture></div>'
      + '<ol class="pb-scene-hotspots">'
      + '<li class="pb-scene-hotspot" data-pb-hotspot-id="maker"><a href="/about">Maker</a></li>'
      + '<li class="pb-scene-hotspot" data-pb-hotspot-id="shop"><a href="https://shop.example.com/chair" rel="noopener">Shop</a></li>'
      + '<li class="pb-scene-hotspot" data-pb-hotspot-id="seat"><details><summary>Seat &lt;oak&gt;</summary><p>Solid &amp; oiled.</p></details></li>'
      + '<li class="pb-scene-hotspot" data-pb-hotspot-id="back" hidden=""><button type="button" data-pb-hotspot="">Back</button></li>'
      + '<li class="pb-scene-hotspot" data-pb-hotspot-id="spin" hidden=""><button type="button" data-pb-hotspot="">Spin</button></li>'
      + '</ol>',
    );
    expect(html).toContain('<figcaption class="pb-scene-caption">An oak chair.\nTurn it with the arrow keys.</figcaption></figure>');
    expect(html).not.toContain('role="img"');
    expect(data(html)).toEqual({
      version: 1,
      sceneId: 'chair-scene',
      model: 'https://assets.example.com/files/chair.3f9a1c2b7d4e.glb',
      wasm: '/assets/scene-interaction.0123456789ab.wasm',
      camera: { type: 'perspective', fov: 40, position: [0, 1, 4] },
      limits: { minDistance: 1, maxDistance: 9, minPolar: 10, maxPolar: 100, pan: false, zoom: true },
      controls: { autoRotate: true, autoRotateSpeed: 15, damping: 0.3, load: 'visible' },
      keybindings: { KeyA: 'orbitLeft' },
      lighting: null,
      hotspots: [
        { id: 'maker', position: [0, 1, 0] },
        { id: 'shop', position: [0, 0.5, 0] },
        { id: 'seat', position: [0, 0, 1], normal: [0, 0, 1] },
        { id: 'back', position: [0, 1, -1], view: { azimuth: 180, polar: 80, distance: 4, target: [0, 0, 0] } },
        { id: 'spin', position: [1, 0, 0], action: { type: 'dispatch', name: 'chair-spin' } },
      ],
    });
    expect(css).toContain('.pb-scene-stage');
  });

  it('links the bundled model and poster files, behind the base path', () => {
    const { html } = renderPage(doc(), 'home', { assetPath: '/assets', basePath: '/blog' });
    expect(data(html).model).toBe('/blog/assets/chair.3f9a1c2b7d4e.glb');
    expect(html).toContain('src="/blog/assets/chair-800w.0123456789ab.jpg"');
    expect(html).toContain('<a href="/blog/about">');
  });

  it('drops a hotspot link with a disallowed scheme and keeps its label', () => {
    const { html, warnings } = renderPage(doc((s) => {
      s.hotspots![0] = { id: 'maker', type: 'link', label: 'Maker', url: 'javascript:alert(1)', position: [0, 0, 0] };
      return s;
    }), 'home');
    expect(html).toContain('<li class="pb-scene-hotspot" data-pb-hotspot-id="maker"><span>Maker</span></li>');
    expect(html).not.toContain('javascript:');
    expect(warnings.map((w) => w.code)).toEqual(['invalid-url']);
  });

  it('escapes the data so nothing in it can close its script element', () => {
    const hostile = '</script><script>alert(1)</script>';
    const page = makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: hostile, label: hostile } })], {
      scenes: { [hostile]: { ...scene, id: hostile } },
      assets: { chair: { ...model, url: `https://x.example/${hostile}.glb` }, poster },
    });
    const { html } = renderPage(page, 'home');
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const read = data(html);
    expect(read.sceneId).toBe(hostile);
    expect(read.model).toContain(hostile);
  });

  it('passes the scene lights on, and none for an empty lighting object', () => {
    expect(data(renderPage(doc(), 'home').html).lighting).toBeNull();
    expect(data(renderPage(doc((s) => ({ ...s, lighting: {} })), 'home').html).lighting).toBeNull();
    expect(sceneLighting({ ambient: 0.5 })).toEqual({ ambient: 0.5, directional: null, pointLights: [] });
    const lit = doc((s) => ({
      ...s,
      lighting: {
        directional: { intensity: 3, position: [0, 5, 0], direction: [0, -1, 0] },
        pointLights: [{ id: 'bulb', intensity: 20, position: [1, 1, 1] }],
      },
    }));
    expect(data(renderPage(lit, 'home').html).lighting).toEqual({
      ambient: 0,
      directional: { intensity: 3, position: [0, 5, 0], direction: [0, -1, 0] },
      pointLights: [{ intensity: 20, position: [1, 1, 1] }],
    });
  });

  it('marks a scene that loads on request', () => {
    const { html } = renderPage(doc((s) => ({ ...s, controls: { ...s.controls!, load: 'interaction' } })), 'home');
    expect(html).toContain('data-pb-load="interaction"');
  });

  it('renders malformed scene data as far as it can, without throwing', () => {
    const page = (scene: unknown, assets: Record<string, unknown> = { chair: model }) =>
      makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: 's', label: 'Chair' } })], {
        scenes: { s: scene } as never,
        assets: assets as never,
      });
    for (const scene of [null, 5, 'scene', []]) {
      const { html, warnings } = renderPage(page(scene), 'home');
      expect(warnings.map((w) => w.code), JSON.stringify(scene)).toEqual(['missing-scene']);
      expect(html).not.toContain('pb-scene-data');
    }
    const messy = renderPage(page({
      id: 's',
      modelAssetId: 'chair',
      camera: null,
      hotspots: [null, 'x', { id: 7, type: 'info', label: 'No id' }, { id: 'ok', type: 'link', label: 5, url: 3, position: [0, 0, 0] }],
      lighting: { pointLights: 4, directional: 'sun' },
      controls: 'fast',
      keybindings: 9,
      description: { text: 'no' },
      posterAssetId: 12,
    }), 'home');
    expect(messy.warnings.map((w) => w.code)).toEqual(['invalid-url']);
    expect(messy.html).toContain('<li class="pb-scene-hotspot" data-pb-hotspot-id="ok"><span></span></li>');
    expect(messy.html).not.toContain('figcaption');
    const json = /class="pb-scene-data">(.*?)<\/script>/s.exec(messy.html)![1]!;
    expect(JSON.parse(json)).toMatchObject({
      camera: { type: 'perspective' },
      limits: null,
      controls: { autoRotate: false, autoRotateSpeed: 0, damping: 0.5, load: 'visible' },
      keybindings: {},
      lighting: { ambient: 0, directional: null, pointLights: [] },
      hotspots: [{ id: 'ok', position: [0, 0, 0] }],
    });
    const badAsset = renderPage(page({ id: 's', modelAssetId: 'chair', camera: { type: 'perspective' } }, { chair: null }), 'home');
    expect(badAsset.warnings.map((w) => w.code)).toEqual(['missing-asset']);
  });

  it('warns about a missing scene, model or poster, and renders no data to load', () => {
    const missingScene = renderPage(makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: 'gone', label: 'Gone' } })]), 'home');
    expect(missingScene.warnings.map((w) => w.code)).toEqual(['missing-scene']);
    expect(missingScene.html).toBe(
      '<main data-page-id="home" class="pb-page"><figure data-node-id="m" class="pb-node pb-model3d" aria-label="Gone"><div class="pb-scene-stage"><div class="pb-scene-poster"></div></div></figure></main>',
    );
    expect(missingScene.scenes).toBeUndefined();

    const noModel = renderPage(doc((s) => ({ ...s, modelAssetId: 'poster', posterAssetId: 'nothing' })), 'home');
    expect(noModel.warnings.map((w) => w.code)).toEqual(['missing-asset', 'missing-asset']);
    expect(noModel.html).not.toContain('pb-scene-data');
    expect(noModel.html).not.toContain('data-pb-scene');
    expect(noModel.html).toContain('<div class="pb-scene-poster"></div>');
    expect(noModel.html).toContain('data-pb-hotspot-id="maker"');
  });

  it('renders a scene with no model yet as its poster, label and hotspots, with nothing to load', () => {
    const page = doc((s) => {
      delete s.modelAssetId;
      return s;
    });
    const { html, warnings, scenes } = renderPage(page, 'home');
    expect(warnings.map((w) => w.message)).toEqual(['Scene "chair-scene" has no model yet; its poster and hotspots are shown.']);
    expect(scenes).toBeUndefined();
    expect(html).not.toContain('data-pb-scene');
    expect(html).not.toContain('pb-scene-data');
    expect(html).toContain('<picture class="pb-scene-poster">');
    expect(html).toContain('<a href="/about">Maker</a>');
    expect(renderHtmlDocument(page, 'home', { sceneBootScript: '/boot.js' }).html).not.toContain('<script');
  });

  it('renders a 3D element with no scene yet as its label', () => {
    const { html, warnings } = renderPage(makeDoc([node('m', 'model3d', 'home', { properties: { label: 'Coming soon' } })]), 'home');
    expect(warnings.map((w) => w.code)).toEqual(['missing-scene']);
    expect(html).toContain('<figure data-node-id="m" class="pb-node pb-model3d" aria-label="Coming soon"><div class="pb-scene-stage"><div class="pb-scene-poster"></div></div></figure>');
  });

  it('drops a model with an unsafe URL, which the schema lets through as a URI reference', () => {
    const page = doc();
    page.assets.chair = { ...model, url: 'javascript:alert(1)' };
    const { html, warnings } = renderPage(page, 'home');
    expect(warnings.map((w) => w.code)).toEqual(['invalid-url']);
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('pb-scene-data');
  });

  it('adds the boot script as a module only to pages with a scene', () => {
    const options = { sceneBootScript: '/assets/scene-boot.0123456789ab.js', inViewScript: '/assets/in-view.js' };
    const withScene = renderHtmlDocument(doc(), 'home', options).html;
    expect(withScene).toContain('<script type="module" src="/assets/scene-boot.0123456789ab.js"></script>');
    expect(withScene).not.toContain('in-view.js');
    const plain = renderHtmlDocument(makeDoc([node('t', 'text', 'home', { properties: { text: 'Hi' } })]), 'home', options).html;
    expect(plain).not.toContain('<script');
  });
});
