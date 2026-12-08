/**
 * A `model3d` node: the markup of a 3D scene. It is the no-JavaScript version of the scene and stays the fallback
 * wherever the viewer (packages/scene-runtime) cannot run: a poster in a stage, and the hotspots as an ordered list of
 * links, disclosures and (hidden) buttons. The viewer turns it into a live view, reading what the markup does not
 * say from the `pb-scene-data` JSON (see `scene-data.ts`).
 */

import type { AssetRef, Hotspot, Node, Scene3D, SceneControls } from '@portfolio-blog/schema-ts';
import { pictureSources } from './assets.js';
import { escapeHtml, sanitizeUrl, withBasePath } from './escape.js';
import type { ResolvedRect } from './layout.js';
import { isRecord, own } from '@portfolio-blog/document/helpers';
import { tag } from './escape.js';
import { imageSizes, type NodeContext } from './nodes.js';
import type { SceneData, SceneHotspotData, SceneLighting } from './scene-data.js';
import type { RenderWarning } from './types.js';

/** A processed model's file name in the asset pipeline's store (`ModelInfo.file`), e.g. `chair.3f9a1c2b7d4e.glb`. */
export const MODEL_FILE_PATTERN = /^[a-z0-9][a-z0-9-]*\.[0-9a-f]{12}\.glb$/;
/** Addresses on another site: a scheme or a protocol-relative `//host`. */
const EXTERNAL = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;

/** Where the model's GLB is linked from: the bundled file when the site has its assets, else the asset's URL. */
function modelUrl(asset: AssetRef, ctx: NodeContext): string | null {
  const file = asset.model?.file;
  if (ctx.assetPath !== undefined && typeof file === 'string' && MODEL_FILE_PATTERN.test(file)) {
    return withBasePath(`${ctx.assetPath}/${file}`, ctx.basePath);
  }
  const url = sanitizeUrl(asset.url);
  return url === null ? null : withBasePath(url, ctx.basePath);
}

/**
 * A scene as the renderer reads it. The document is not validated before rendering, so whatever an imported file holds
 * under a scene's key arrives here: only the parts of the right shape are kept, and anything else reads as left out.
 */
function readScene(raw: unknown): Scene3D | undefined {
  if (!isRecord(raw)) return undefined;
  const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const record = <T>(value: unknown) => (isRecord(value) ? (value as T) : undefined);
  const hotspots = (Array.isArray(raw.hotspots) ? raw.hotspots : [])
    .filter((hotspot): hotspot is Hotspot => isRecord(hotspot) && typeof hotspot.id === 'string')
    .map((hotspot) => ({ ...hotspot, label: str(hotspot.label) ?? '' }));
  const camera = record<Scene3D['camera']>(raw.camera);
  return {
    id: str(raw.id) ?? '',
    modelAssetId: str(raw.modelAssetId),
    posterAssetId: str(raw.posterAssetId),
    description: str(raw.description),
    camera: camera ? { ...camera, limits: record(camera.limits) } : { type: 'perspective' },
    controls: record(raw.controls),
    keybindings: record(raw.keybindings),
    lighting: record(raw.lighting),
    hotspots,
  };
}

/** The poster in the stage: the image asset as a `<picture>`, or an empty box the size of the stage. */
function poster(scene: Scene3D | undefined, node: Node, ctx: NodeContext, rects: readonly ResolvedRect[]): string {
  const empty = tag('div', { class: 'pb-scene-poster' });
  const id = scene?.posterAssetId;
  if (id === undefined) return empty;
  const asset = own(ctx.doc.assets, id);
  if (!isRecord(asset) || asset.type !== 'image') {
    ctx.warn({ code: 'missing-asset', message: `Scene "${scene!.id}" references missing poster image "${id}".`, nodeId: node.id });
    return empty;
  }
  const picture = pictureSources(asset, ctx.basePath, ctx.assetPath);
  const src = picture?.src ?? sanitizeUrl(asset.url);
  if (src === null) return empty;
  const sizes = picture && (picture.srcset !== undefined || picture.sources.length > 0) ? imageSizes(rects) : undefined;
  // The figure's label names the scene; the poster only shows it.
  const img = tag('img', {
    src: picture ? src : withBasePath(src, ctx.basePath),
    srcset: picture?.srcset,
    sizes: picture?.srcset === undefined ? undefined : sizes,
    width: picture?.width === undefined ? undefined : String(picture.width),
    height: picture?.height === undefined ? undefined : String(picture.height),
    alt: '',
    loading: 'lazy',
    decoding: 'async',
  });
  const sources = (picture?.sources ?? []).map((source) => tag('source', { type: source.type, srcset: source.srcset, sizes }));
  return tag('picture', { class: 'pb-scene-poster' }, sources.join('') + img);
}

/** One hotspot as a list item that works without JavaScript; buttons stay hidden until the viewer runs. */
function hotspotItem(hotspot: Hotspot, node: Node, ctx: NodeContext): string {
  const label = escapeHtml(hotspot.label);
  const item = (inner: string, hidden = false) =>
    tag('li', { class: 'pb-scene-hotspot', 'data-pb-hotspot-id': hotspot.id, hidden: hidden ? '' : undefined }, inner);
  switch (hotspot.type) {
    case 'link': {
      const url = typeof hotspot.url === 'string' ? sanitizeUrl(hotspot.url) : null;
      if (url === null) {
        ctx.warn({ code: 'invalid-url', message: `Hotspot "${hotspot.id}" links to a disallowed address; it was dropped.`, nodeId: node.id });
        return item(tag('span', {}, label));
      }
      const external = EXTERNAL.test(url) && !url.startsWith('#');
      return item(tag('a', { href: withBasePath(url, ctx.basePath), rel: external ? 'noopener' : undefined }, label));
    }
    case 'info':
      return item(tag('details', {}, tag('summary', {}, label) + (hotspot.description ? tag('p', {}, escapeHtml(hotspot.description)) : '')));
    default:
      return item(tag('button', { type: 'button', 'data-pb-hotspot': '' }, label), true);
  }
}

function hotspotData(hotspot: Hotspot): SceneHotspotData {
  const { id, position, normal } = hotspot;
  const view = hotspot.type === 'navigation' && hotspot.view;
  const action = hotspot.type === 'button' && hotspot.action;
  return { id, position, ...(normal && { normal }), ...(view && { view }), ...(action && { action }) };
}

/** The scene's JSON, safe inside a `<script>`: `<` (and the line separators JSON allows but scripts once did not) escaped. */
function sceneJson(data: SceneData): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** The scene's lights for the viewer, or `null` for none set (an empty object too), which keeps its defaults. */
export function sceneLighting(lighting: Scene3D['lighting']): SceneLighting | null {
  if (!isRecord(lighting) || Object.keys(lighting).length === 0) return null;
  const lights = Array.isArray(lighting.pointLights) ? lighting.pointLights.filter(isRecord) : [];
  // Objects are passed on as they are: the viewer checks each number and point before it uses them.
  return {
    ambient: typeof lighting.ambient === 'number' ? lighting.ambient : 0,
    directional: isRecord(lighting.directional) ? (lighting.directional as SceneLighting['directional']) : null,
    pointLights: lights.map(({ intensity, position }) => ({ intensity, position }) as SceneLighting['pointLights'][number]),
  };
}

/** How a scene behaves when it sets no `controls`; the editor starts its controls from these too. */
export const DEFAULT_SCENE_CONTROLS: Readonly<SceneControls> = { autoRotate: false, autoRotateSpeed: 0, damping: 0.5, load: 'visible' };

function sceneData(scene: Scene3D, model: string, ctx: NodeContext): SceneData {
  const { camera } = scene;
  return {
    version: 1,
    sceneId: scene.id,
    model,
    wasm: ctx.sceneWasm ?? '',
    // Only for JSON.stringify, which leaves out the fields that are undefined.
    camera: { type: camera.type, fov: camera.fov, position: camera.position, target: camera.target },
    limits: camera.limits ?? null,
    controls: scene.controls ?? { ...DEFAULT_SCENE_CONTROLS },
    keybindings: scene.keybindings ?? {},
    lighting: sceneLighting(scene.lighting),
    hotspots: (scene.hotspots ?? []).map(hotspotData),
  };
}

/**
 * The scene a `model3d` node shows. A missing scene or model renders the figure with what it has (the poster, the
 * label) and no data, so nothing tries to load it, with a warning.
 */
export function renderScene(node: Node, ctx: NodeContext, rects: readonly ResolvedRect[], common: Record<string, string | undefined>): string {
  const props = typeof node.properties === 'object' && node.properties !== null ? (node.properties as Record<string, unknown>) : {};
  const sceneId = typeof props.sceneId === 'string' ? props.sceneId : undefined;
  const label = typeof props.label === 'string' && props.label !== '' ? props.label : '3D model';
  const scene = sceneId === undefined ? undefined : readScene(own(ctx.doc.scenes, sceneId));
  const warn = (code: RenderWarning['code'], message: string) => ctx.warn({ code, message, nodeId: node.id });
  if (sceneId === undefined) warn('missing-scene', 'This 3D element has no scene yet; only its label is shown.');
  else if (!scene) warn('missing-scene', `Model references missing scene "${sceneId}".`);
  const stored = scene?.modelAssetId === undefined ? undefined : own(ctx.doc.assets, scene.modelAssetId);
  const asset = isRecord(stored) ? stored : undefined;
  const model = asset?.type === 'model' ? modelUrl(asset, ctx) : null;
  if (scene && scene.modelAssetId === undefined) warn('missing-asset', `Scene "${scene.id}" has no model yet; its poster and hotspots are shown.`);
  else if (scene && asset?.type !== 'model') warn('missing-asset', `Scene "${scene.id}" references missing model "${scene.modelAssetId}".`);
  else if (scene && model === null) warn('invalid-url', `Scene "${scene.id}" has a model address with a disallowed scheme.`);
  const live = scene !== undefined && model !== null;
  if (live && ctx.scenes) ctx.scenes.found = true;
  const hotspots = (scene?.hotspots ?? []).map((hotspot) => hotspotItem(hotspot, node, ctx)).join('');
  const inner = [
    tag('div', { class: 'pb-scene-stage' }, poster(scene, node, ctx, rects)),
    hotspots === '' ? '' : tag('ol', { class: 'pb-scene-hotspots' }, hotspots),
    live ? `<script type="application/json" class="pb-scene-data">${sceneJson(sceneData(scene, model, ctx))}</script>` : '',
    scene?.description ? tag('figcaption', { class: 'pb-scene-caption' }, escapeHtml(scene.description)) : '',
  ].join('');
  return tag('figure', {
    ...common,
    'data-pb-scene': live ? scene.id : undefined,
    'data-pb-model': live ? model : undefined,
    'data-pb-load': live && scene.controls?.load === 'interaction' ? 'interaction' : undefined,
    'aria-label': label,
  }, inner);
}

/**
 * The CSS a page with a live scene needs, under `scope`. The overlay sits at the stage's top left with no size of its
 * own, so the viewer's pixel positions are the stage's; without the viewer the list stays in the flow, under the
 * poster.
 */
export function sceneCss(scope: string): string {
  const rules = [
    ':where(figure.pb-model3d) { margin: 0; display: flex; flex-direction: column; position: relative; }',
    ':where(.pb-scene-stage) { position: relative; flex: 1 1 auto; min-height: 12rem; overflow: hidden; }',
    ':where(.pb-scene-poster) { display: block; width: 100%; height: 100%; }',
    ':where(.pb-scene-poster img) { display: block; width: 100%; height: 100%; object-fit: contain; }',
    ':where(.pb-scene-canvas) { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; transition: opacity 0.3s; touch-action: none; }',
    ':where(.pb-scene-ready .pb-scene-canvas) { opacity: 1; }',
    ':where(.pb-scene-ready .pb-scene-poster) { visibility: hidden; }',
    ':where(.pb-scene-help) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }',
    ':where(.pb-scene-live .pb-scene-hotspots) { position: absolute; top: 0; left: 0; width: 0; height: 0; margin: 0; padding: 0; list-style: none; }',
    ':where(.pb-scene-live .pb-scene-hotspot) { position: absolute; top: 0; left: 0; white-space: nowrap; }',
    ':where(.pb-scene-live .pb-scene-hotspot[data-pb-dim]) { opacity: 0.45; }',
    ':where(.pb-scene-live .pb-scene-hotspot :is(a, button, summary)) { display: inline-block; padding: 0.25em 0.6em; border: 1px solid rgb(0 0 0 / 0.25); border-radius: 999px; background: rgb(255 255 255 / 0.92); color: #111; font: inherit; cursor: pointer; }',
    ':where(.pb-scene-live .pb-scene-hotspot details > p) { max-width: 16rem; margin: 0.25rem 0 0; padding: 0.5rem; border-radius: 0.25rem; background: rgb(255 255 255 / 0.95); color: #111; white-space: normal; }',
    ':where(.pb-scene-load, .pb-scene-pause) { position: absolute; padding: 0.4em 0.8em; border: 1px solid rgb(0 0 0 / 0.25); border-radius: 0.25rem; background: #fff; color: #111; font: inherit; cursor: pointer; }',
    ':where(.pb-scene-load) { top: 50%; left: 50%; transform: translate(-50%, -50%); }',
    ':where(.pb-scene-pause) { top: 0.5rem; right: 0.5rem; }',
    ':where(.pb-scene-status:empty) { display: none; }',
    '@media (prefers-reduced-motion: reduce) { :where(.pb-scene-canvas) { transition: none; } }',
  ];
  return rules.map((rule) => (rule.startsWith('@media') ? rule.replace(':where(.pb-scene-canvas)', `${scope} :where(.pb-scene-canvas)`) : `${scope} ${rule}`)).join('\n');
}
