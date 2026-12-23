import type { AssetRef, SiteDocument } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { loadAssets, needsSceneRuntime, publishSite, type PublishOptions, type PublishedFile } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);

const runtime: PublishedFile[] = [
  { path: 'assets/scene-boot.0123456789ab.js', content: 'boot', contentType: 'text/javascript; charset=utf-8' },
  { path: 'assets/scene-viewer.0123456789ac.js', content: 'viewer', contentType: 'text/javascript; charset=utf-8' },
  { path: 'assets/scene-interaction.0123456789ad.wasm', content: new Uint8Array([0, 97, 115, 109]), contentType: 'application/wasm' },
];

const glb = new TextEncoder().encode('a model');
/** The SHA-256 of `glb`, so the bundled file checks out. */
const GLB_SHA = '97ff8a35544dcf40ad84047074439dd6aa3a0be469ea578a1b1c017d939ec61c';

function modelAsset(sha256: string): AssetRef {
  return {
    id: 'chair',
    type: 'model',
    url: 'https://assets.example.com/files/chair.' + sha256.slice(0, 12) + '.glb',
    model: {
      file: `chair.${sha256.slice(0, 12)}.glb`,
      bytes: glb.length,
      sha256,
      triangles: 12,
      vertices: 24,
      textures: 0,
      bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
      extensions: [],
    },
  };
}

function sceneDoc(model: AssetRef = modelAsset(GLB_SHA)): SiteDocument {
  const doc = makeDoc({ home: '/', about: '/about' }, [node('m', 'model3d', 'home', { properties: { sceneId: 's', label: 'Chair' } })]);
  doc.assets = {
    chair: model,
    poster: {
      id: 'poster',
      type: 'image',
      url: 'https://assets.example.com/files/chair.jpg',
      variants: [{ url: 'https://assets.example.com/files/chair-640w.0123456789ab.jpg', file: 'chair-640w.0123456789ab.jpg', mimeType: 'image/jpeg', width: 640, height: 480 }],
    },
  };
  doc.scenes = { s: { id: 's', modelAssetId: 'chair', posterAssetId: 'poster', camera: { type: 'perspective' } } };
  return doc;
}

const text = (result: ReturnType<typeof publishSite>, path: string) => result.files.find((file) => file.path === path)?.content as string;

describe('publishing 3D scenes', () => {
  it('writes the scene runtime and links it from the pages with a scene, behind the base path', () => {
    const result = publishSite(sceneDoc(), { sceneRuntime: runtime, basePath: '/site' });
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual([
      '_headers',
      'about/index.html',
      'assets/scene-boot.0123456789ab.js',
      'assets/scene-interaction.0123456789ad.wasm',
      'assets/scene-viewer.0123456789ac.js',
      'index.html',
    ]);
    expect(result.files.find((file) => file.path.endsWith('.wasm'))!.content).toEqual(new Uint8Array([0, 97, 115, 109]));
    const home = text(result, 'index.html');
    expect(home).toContain('<script type="module" src="/site/assets/scene-boot.0123456789ab.js"></script>');
    expect(home).toContain('"wasm":"/site/assets/scene-interaction.0123456789ad.wasm"');
    expect(text(result, 'about/index.html')).not.toContain('<script');
    expect(codes(result.warnings)).toEqual(['needs-wasm-csp']);
  });

  it('lets only the pages with a scene run Wasm, and fetch linked models from their asset server', () => {
    const policies = (options: PublishOptions) => Object.fromEntries(
      text(publishSite(sceneDoc(), { sceneRuntime: runtime, ...options }), '_headers').trim().split(/\n(?=\/)/)
        .map((rule) => rule.split('\n  Content-Security-Policy: ')),
    );
    const { '/about/': about, '/': home } = policies({});
    expect(about).not.toMatch(/wasm|blob/);
    expect(home).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(home).toContain("img-src 'self' https: blob:;");
    expect(home).toContain("connect-src 'self' blob: https://assets.example.com;");
    expect(policies({ bundleAssets: true })['/']).toContain("connect-src 'self' blob:;");
    // A URL that is more than a host and port adds nothing to the policy.
    const odd = sceneDoc();
    (odd.assets!['poster'] as { url: string }).url = "https://evil.example;script-src *;/x.jpg";
    const withOdd = text(publishSite(odd, { sceneRuntime: runtime }), '_headers');
    expect(withOdd).not.toContain('evil');
    expect(withOdd).toContain("connect-src 'self' blob: https://assets.example.com;");
    // A protocol-relative URL (each asset's own; its variants keep https) is fetched with the page's scheme: its host goes in without one.
    const relative = sceneDoc();
    for (const asset of Object.values(relative.assets!)) {
      const ref = asset as { url: string };
      ref.url = ref.url.replace(/^https:/, '');
    }
    expect(text(publishSite(relative, { sceneRuntime: runtime }), '_headers')).toContain("connect-src 'self' blob: assets.example.com https://assets.example.com;");
  });

  it('writes no runtime for a site without scenes, even when it is given', () => {
    const result = publishSite(makeDoc({ home: '/' }), { sceneRuntime: runtime });
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual(['_headers', 'index.html']);
    expect(result.warnings).toEqual([]);
  });

  it('refuses a site with a scene and no runtime, writing nothing', () => {
    const result = publishSite(sceneDoc());
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(codes(result.errors)).toEqual(['missing-scene-runtime']);
    expect(result.errors[0]!.message).toContain('Pages with 3D scenes (/)');
  });

  it('refuses runtime files that are not the runtime', () => {
    const result = publishSite(sceneDoc(), { sceneRuntime: [{ path: 'index.html', content: 'x', contentType: 'text/html' }] });
    expect(codes(result.errors)).toEqual(['missing-scene-runtime']);
    const incomplete = publishSite(sceneDoc(), { sceneRuntime: runtime.slice(0, 2) });
    expect(incomplete.errors[0]!.message).toBe('The scene runtime must have one boot script and one Wasm module.');
  });

  it('reserves the runtime paths, so no page can publish over them', () => {
    const doc = sceneDoc();
    doc.pages.clash = { id: 'clash', route: '/assets/scene-boot.0123456789ab.js', title: 'Clash' };
    const result = publishSite(doc, { sceneRuntime: runtime });
    expect(codes(result.errors)).toEqual(['path-conflict']);
  });

  it('neither needs the runtime for nor bundles a scene shown only under a leaf, which is not rendered', () => {
    const doc = sceneDoc();
    doc.nodes = { lock: node('lock', 'locked', 'home', { properties: { label: 'Locked' } }), m: { ...doc.nodes.m!, parentId: 'lock' } };
    const result = publishSite(doc, { bundleAssets: true });
    expect(result.ok).toBe(true);
    expect(result.assets).toEqual([]);
    expect(text(result, 'index.html')).not.toContain('data-pb-scene');
  });

  it('bundles the model and its poster, checked against their hashes', async () => {
    const result = publishSite(sceneDoc(), { sceneRuntime: runtime, bundleAssets: true });
    expect(result.assets.map(({ path, sha256, mimeType }) => ({ path, sha256, mimeType }))).toEqual([
      { path: 'assets/chair-640w.0123456789ab.jpg', sha256: undefined, mimeType: 'image/jpeg' },
      { path: `assets/chair.${GLB_SHA.slice(0, 12)}.glb`, sha256: GLB_SHA, mimeType: 'model/gltf-binary' },
    ]);
    expect(text(result, 'index.html')).toContain(`"model":"/assets/chair.${GLB_SHA.slice(0, 12)}.glb"`);
    const model = result.assets.find((asset) => asset.path.endsWith('.glb'))!;
    expect((await loadAssets([model], async () => glb)).failures).toEqual([]);
    const tampered = await loadAssets([model], async () => new TextEncoder().encode('another model'));
    expect(tampered.failures.map((failure) => failure.reason)).toEqual(['its content does not match its SHA-256']);
  });

  it('warns about a model it cannot bundle, and a model served from this computer', () => {
    const unprocessed: AssetRef = { id: 'chair', type: 'model', url: 'http://localhost:8787/files/chair.glb' };
    const bundled = publishSite(sceneDoc(unprocessed), { sceneRuntime: runtime, bundleAssets: true });
    expect(bundled.ok).toBe(true);
    expect(codes(bundled.warnings)).toEqual(['model-not-bundled', 'local-asset', 'needs-wasm-csp']);
    expect(bundled.assets.map((asset) => asset.path)).toEqual(['assets/chair-640w.0123456789ab.jpg']);
    const linked = publishSite(sceneDoc(unprocessed), { sceneRuntime: runtime });
    expect(linked.warnings[0]!.message).toMatch(/^Model "chair" is served from this computer \(localhost:8787\)/);
  });

  it('publishes a scene with no model yet without the runtime', () => {
    const doc = sceneDoc();
    delete doc.scenes.s!.modelAssetId;
    expect(needsSceneRuntime(doc)).toBe(false);
    const result = publishSite(doc);
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual(['_headers', 'about/index.html', 'index.html']);
  });

  // publishSite does not validate first, so a scene can be anything an imported file holds.
  it.each([null, 7, 'scene', []])('publishes a 3D element whose scene is %j as a missing scene, without throwing', (stored) => {
    const doc = sceneDoc();
    (doc.scenes as Record<string, unknown>).s = stored;
    expect(needsSceneRuntime(doc)).toBe(false);
    const result = publishSite(doc);
    expect(result.ok).toBe(true);
    expect(codes(result.warnings)).toEqual(['missing-scene']);
    expect(result.assets).toEqual([]);
  });

  it('says when a document needs the runtime', () => {
    expect(needsSceneRuntime(sceneDoc())).toBe(true);
    const noScene = sceneDoc();
    noScene.scenes = {};
    expect(needsSceneRuntime(noScene)).toBe(false);
    expect(needsSceneRuntime(makeDoc({ home: '/' }))).toBe(false);
  });
});
