/**
 * Editing the selected 3D element's scene: uploads (model and poster), the scene dialog and its live view, placing
 * and dragging hotspots, and the commands that need the scene module. The edits themselves are pure
 * (`scene-editing.ts`); the panel is `ScenePanel.tsx` and the dialog `SceneDialog.tsx`.
 *
 * three.js and the scene module load on demand, the first time the dialog opens or a command needs them (like the
 * vector geometry in `vector-state.ts`), and editing waits for them; the panel's fields work without them.
 */

import { createMemo, createResource, createSignal, type Accessor } from 'solid-js';
import type { Hotspot, Node, Scene3D, SiteDocument, ValidationIssue, Vec3 } from '@portfolio-blog/document';
import { moveHotspot } from '@portfolio-blog/document';
import { uploadImage, uploadModel, type AssetServerSettings } from './assets.js';
import { describeIssues } from './editor-state';
import type { CommitOptions } from './history';
import {
  boundsCentre,
  boundsRadius,
  modelAsset,
  model3dProperties,
  placeHotspot,
  placeModel,
  placePoster,
  replaceHotspot,
  roundVec,
  sceneOfNode,
  setStartView,
  sortHotspots,
  viewOf,
} from './scene-editing';
import type { ModelPoint, ProjectedHotspot, SceneViewport } from './scene-viewport';

/** Whether three.js and the scene module, loaded when first needed, can be used yet. */
type SceneToolsStatus = 'idle' | 'loading' | 'ready' | 'failed';

/** The viewport the reading order is worked out for: a typical 16:9 stage. */
const DEFAULT_VIEWPORT = { w: 1600, h: 900 };

interface SceneDeps {
  document: Accessor<SiteDocument>;
  selectedNode: Accessor<Node | null>;
  commit(next: SiteDocument, options?: CommitOptions): boolean;
  /** Applies an edit; returns why it was refused, or an empty list. */
  tryCommit(next: SiteDocument, options?: CommitOptions): ValidationIssue[];
  setStatus(status: string): void;
  /** Where uploads go, and their token: the account's when signed in (asset-state.ts). */
  uploadTarget(): Promise<AssetServerSettings>;
  /** Tells the editor the dialog opened or closed, so its own shortcuts wait while it is open. */
  dialogChanged(open: boolean): void;
}

export type SceneEditor = ReturnType<typeof createSceneEditor>;

/** The module with three.js, fetched once per editor session however often the dialog opens. */
let tools: Promise<typeof import('./scene-viewport') & { interaction: import('./scene-viewport').SceneInteraction }> | undefined;

function loadTools() {
  if (!tools) {
    tools = import('./scene-viewport').then(async (module) => ({ ...module, interaction: await module.loadInteraction() }));
    // A failed download is tried again the next time it is wanted.
    tools.catch(() => { tools = undefined; });
  }
  return tools;
}

/** The error key, and undo group, of one of the scene's fields. */
export const sceneField = (sceneId: string, name: string) => `scene:${sceneId}:${name}`;
/** The undo group of the scene's start view: setting it again soon after is one step. */
export const cameraGroup = (sceneId: string) => `scene:${sceneId}:camera`;
/** The undo group, and error field, of a hotspot's field: a run of typing in it is one step. */
export const hotspotField = (sceneId: string, hotspotId: string, field: string) => `scene:${sceneId}:hotspot:${hotspotId}:${field}`;

export function createSceneEditor(deps: SceneDeps) {
  const node = createMemo(() => (model3dProperties(deps.selectedNode()) ? deps.selectedNode() : null));
  const scene = createMemo<Scene3D | undefined>(() => sceneOfNode(deps.document(), node()));

  const [wanted, setWanted] = createSignal(false);
  const [loaded] = createResource(wanted, () =>
    loadTools().catch((error: unknown) => {
      console.error('The 3D tools did not load; the scene view is off.', error);
      return null;
    }),
  );
  const status = (): SceneToolsStatus => (!wanted() ? 'idle' : loaded.loading ? 'loading' : loaded() ? 'ready' : 'failed');

  const [dialogOpen, setDialogOpen] = createSignal(false);
  const [placing, setPlacing] = createSignal(false);
  const [projected, setProjected] = createSignal<readonly ProjectedHotspot[]>([]);
  /**
   * The drag in progress: the hotspot and, once the pointer has been over the model, where it is now. Shown until the
   * drag is released and committed, or cancelled. A drag is named by a number, so a marker still held after Escape
   * cancelled its drag cannot bring it back.
   */
  const [drag, setDrag] = createSignal<{ token: number; id: string; point: ModelPoint | null } | null>(null);
  let dragTokens = 0;
  const [viewport, setViewport] = createSignal<SceneViewport | null>(null);
  /** The hotspot whose fields the panel shows: picked in the list, or on its marker in the view. */
  const [selectedHotspot, setSelectedHotspot] = createSignal<string | null>(null);

  const [modelUploading, setModelUploading] = createSignal(false);
  const [modelError, setModelError] = createSignal<string | null>(null);
  const [posterUploading, setPosterUploading] = createSignal(false);
  const [posterError, setPosterError] = createSignal<string | null>(null);

  /** The hotspots as the view shows them: the document's, with a dragged one where the pointer is. */
  const hotspots = createMemo<Hotspot[]>(() => {
    const draft = drag();
    const point = draft?.point;
    return (scene()?.hotspots ?? []).map((h) => (point && h.id === draft.id ? { ...h, position: point.position, normal: point.normal } : h));
  });

  function openDialog() {
    if (!scene()) return;
    setWanted(true);
    setDialogOpen(true);
    deps.dialogChanged(true);
  }

  function closeDialog() {
    if (!dialogOpen()) return;
    setPlacing(false);
    setDrag(null);
    setDialogOpen(false);
    deps.dialogChanged(false);
  }

  async function uploadModelFile(file: File) {
    const target = node();
    if (!target || modelUploading()) return;
    setModelError(null);
    setModelUploading(true);
    deps.setStatus(`Optimizing ${file.name}…`);
    try {
      const result = await deps.uploadTarget().then(
        (target) => uploadModel(target, file, file.name),
        (error: unknown) => ({ ok: false as const, message: `No upload token from your account: ${error instanceof Error ? error.message : String(error)}` }),
      );
      if (!result.ok) {
        setModelError(result.message);
        deps.setStatus('Model not uploaded');
        return;
      }
      if (!deps.document().nodes[target.id]) {
        deps.setStatus('Model uploaded, but its element was deleted meanwhile');
        return;
      }
      const issues = deps.tryCommit(placeModel(deps.document(), target.id, result.asset));
      if (issues.length > 0) setModelError(`The model could not be added to the document: ${describeIssues(issues)}.`);
    } finally {
      setModelUploading(false);
    }
  }

  /** Uploads an image (a file, or the captured view) as the scene's poster. */
  async function uploadPoster(file: Blob, name: string) {
    const target = scene();
    if (!target || posterUploading()) return;
    setPosterError(null);
    setPosterUploading(true);
    deps.setStatus('Optimizing the poster…');
    try {
      const result = await deps.uploadTarget().then(
        (target) => uploadImage(target, file, name),
        (error: unknown) => ({ ok: false as const, message: `No upload token from your account: ${error instanceof Error ? error.message : String(error)}` }),
      );
      if (!result.ok) {
        setPosterError(result.message);
        deps.setStatus('Poster not uploaded');
        return;
      }
      const issues = deps.tryCommit(placePoster(deps.document(), target.id, result.asset));
      if (issues.length > 0) setPosterError(`The poster could not be added to the document: ${describeIssues(issues)}.`);
    } finally {
      setPosterUploading(false);
    }
  }

  async function capturePoster() {
    const view = viewport();
    const target = scene();
    if (!view || !target || posterUploading()) return;
    let blob: Blob;
    try {
      blob = await view.capture();
    } catch (error) {
      setPosterError(error instanceof Error ? error.message : String(error));
      return;
    }
    await uploadPoster(blob, `${target.id}-poster.png`);
  }

  /** Saves the view as the scene's start view: one undo step. */
  function setStartViewFromView() {
    const state = viewport()?.state;
    const target = scene();
    if (!state || !target) return;
    if (deps.commit(setStartView(deps.document(), target.id, state), { group: cameraGroup(target.id) })) deps.setStatus('Start view set');
  }

  /** Adds a hotspot at a point on the model: one undo step. */
  function place(point: ModelPoint | null) {
    const target = scene();
    if (!target) return;
    if (!point) {
      deps.setStatus('No model there: click on the model to place a hotspot.');
      return;
    }
    const placed = placeHotspot(deps.document(), target.id, point.position, point.normal);
    if (placed.hotspot && deps.commit(placed.document)) {
      setSelectedHotspot(placed.hotspot.id);
      deps.setStatus(`Added ${placed.hotspot.label}`);
    }
  }

  /** Starts dragging a hotspot; the number names this drag in `dragTo` and `endDrag`. */
  function startDrag(id: string): number {
    dragTokens += 1;
    setDrag({ token: dragTokens, id, point: null });
    return dragTokens;
  }

  /** Moves the dragged hotspot to a point on the model; off the model, it stays where it last was. */
  function dragTo(token: number, point: ModelPoint | null) {
    const current = drag();
    if (current?.token === token && point) setDrag({ ...current, point });
  }

  /** Releasing a dragged hotspot commits where it ended: the whole drag is one undo step. */
  function endDrag(token: number) {
    const current = drag();
    const target = scene();
    if (current?.token !== token) return;
    setDrag(null);
    if (!current.point || !target) return;
    deps.commit(moveHotspot(deps.document(), target.id, current.id, roundVec(current.point.position), current.point.normal && roundVec(current.point.normal)));
  }

  const cancelDrag = () => setDrag(null);

  /** Moves the picked hotspot to the model in the middle of the view: dragging, from the keyboard. One undo step. */
  function moveToCentre() {
    const target = scene();
    const hotspot = (target?.hotspots ?? []).find((h) => h.id === selectedHotspot());
    const view = viewport();
    if (!target || !hotspot || !view) return;
    const point = view.pickCentre();
    if (!point) {
      deps.setStatus('No model in the middle of the view: turn the camera to the model first.');
      return;
    }
    const moved = moveHotspot(deps.document(), target.id, hotspot.id, roundVec(point.position), point.normal && roundVec(point.normal));
    if (deps.commit(moved)) deps.setStatus(`Moved ${hotspot.label}`);
  }

  /** The picked hotspot, when it turns the camera to a view: a navigation hotspot, or a button that goes to a view. */
  const hotspotWithView = createMemo(() => {
    const hotspot = (scene()?.hotspots ?? []).find((h) => h.id === selectedHotspot());
    return hotspot && (hotspot.type === 'navigation' || (hotspot.type === 'button' && hotspot.action?.type === 'setView')) ? hotspot : null;
  });

  /** Gives the picked hotspot the 3D view's camera as the view it turns to: one undo step. */
  function useViewForHotspot() {
    const target = scene();
    const hotspot = hotspotWithView();
    const state = viewport()?.state;
    if (!target || !hotspot || !state) return;
    const view = viewOf(state);
    const next = hotspot.type === 'navigation' ? { ...hotspot, view } : { ...hotspot, action: { type: 'setView' as const, view } };
    if (deps.commit(replaceHotspot(deps.document(), target.id, next))) deps.setStatus(`${hotspot.label} now turns the camera to this view`);
  }

  /**
   * A view to start a navigation hotspot or a "turn to a view" action with, picked in the panel: the model from the
   * front and a little above. "Use this view" in the 3D view sets the real one.
   */
  function currentView() {
    const state = viewport()?.state;
    if (state) return viewOf(state);
    const bounds = sceneBounds();
    return { azimuth: 0, polar: 75, distance: boundsRadius(bounds) * 3, target: boundsCentre(bounds) };
  }

  /** The model's bounds as the asset pipeline measured them, when the scene has a processed model. */
  function modelBounds() {
    const target = scene();
    return target ? modelAsset(deps.document(), target)?.model?.bounds : undefined;
  }

  /** The model's bounds: the loaded model's while the dialog shows it, else what the pipeline measured. */
  function sceneBounds(): { min: Vec3; max: Vec3 } {
    return viewport()?.bounds ?? modelBounds() ?? { min: [-1, -1, -1], max: [1, 1, 1] };
  }

  /**
   * Puts the hotspots in reading order (top to bottom, then left to right) as seen from the start view. The command is
   * in the panel, which is inert while the 3D view is open, so there is no other view to see them from.
   */
  async function sortInReadingOrder() {
    const target = scene();
    if (!target || (target.hotspots ?? []).length < 2) return;
    setWanted(true);
    let loadedTools: Awaited<ReturnType<typeof loadTools>>;
    try {
      loadedTools = await loadTools();
    } catch {
      deps.setStatus('The 3D tools could not load, so the hotspots were not sorted. Reload the page to try again.');
      return;
    }
    const state = loadedTools.interaction.init({
      camera: target.camera,
      limits: target.camera.limits ?? null,
      bounds: sceneBounds(),
      viewport: DEFAULT_VIEWPORT,
    });
    const ids = loadedTools.interaction.readingOrder(state, DEFAULT_VIEWPORT, target.hotspots ?? []);
    if (deps.commit(sortHotspots(deps.document(), target.id, ids))) deps.setStatus('Hotspots sorted in reading order');
  }

  return {
    node,
    scene,
    modelBounds,
    status,
    tools: () => loaded() ?? null,
    dialogOpen,
    openDialog,
    closeDialog,
    placing,
    setPlacing,
    projected,
    setProjected,
    hotspots,
    selectedHotspot,
    setSelectedHotspot,
    hotspotWithView,
    useViewForHotspot,
    dragging: () => drag() !== null,
    startDrag,
    dragTo,
    endDrag,
    cancelDrag,
    moveToCentre,
    viewport,
    setViewport,
    place,
    setStartView: setStartViewFromView,
    capturePoster,
    currentView,
    sortInReadingOrder,
    modelUploading,
    modelError,
    uploadModelFile,
    posterUploading,
    posterError,
    uploadPoster,
    clearPosterError: () => setPosterError(null),
  };
}
