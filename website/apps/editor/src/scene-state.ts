/**
 * Editing the selected 3D element's scene: uploads (model and poster), the scene dialog and its live view, placing
 * and dragging hotspots, and the commands that need the scene module. The edits themselves are pure
 * (`scene-editing.ts`); the panel is `ScenePanel.tsx` and the dialog `SceneDialog.tsx`.
 *
 * three.js and the scene module load on demand, the first time the dialog opens or a command needs them (like the
 * vector geometry in `vector-state.ts`), and editing waits for them; the panel's fields work without them.
 */

import { createMemo, createResource, createSignal, type Accessor } from 'solid-js';
import type { Hotspot, Node, Scene3D, SiteDocument, ValidationIssue } from '@portfolio-blog/document';
import { moveHotspot } from '@portfolio-blog/document';
import { uploadImage, uploadModel, type AssetServerSettings } from './assets.js';
import { describeIssues } from './editor-state';
import type { CommitOptions } from './history';
import {
  modelAsset,
  model3dProperties,
  placeHotspot,
  placeModel,
  placePoster,
  replaceHotspot,
  sceneOfNode,
  setStartView,
  sortHotspots,
  viewOf,
} from './scene-editing';
import type { ModelPoint, ProjectedHotspot, SceneViewport } from './scene-viewport';

/** Whether three.js and the scene module, loaded when first needed, can be used yet. */
export type SceneToolsStatus = 'idle' | 'loading' | 'ready' | 'failed';

/** The viewport the reading order is worked out for: a typical 16:9 stage. */
const DEFAULT_VIEWPORT = { w: 1600, h: 900 };

export interface SceneDeps {
  document: Accessor<SiteDocument>;
  selectedNode: Accessor<Node | null>;
  commit(next: SiteDocument, options?: CommitOptions): boolean;
  /** Applies an edit; returns why it was refused, or an empty list. */
  tryCommit(next: SiteDocument, options?: CommitOptions): ValidationIssue[];
  setStatus(status: string): void;
  server: Accessor<AssetServerSettings>;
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
  /** The hotspot being dragged and where it is now, shown until the drag is released and committed. */
  const [dragDraft, setDragDraft] = createSignal<{ id: string; point: ModelPoint } | null>(null);
  const [viewport, setViewport] = createSignal<SceneViewport | null>(null);
  /** The hotspot whose fields the panel shows: picked in the list, or on its marker in the view. */
  const [selectedHotspot, setSelectedHotspot] = createSignal<string | null>(null);

  const [modelUploading, setModelUploading] = createSignal(false);
  const [modelError, setModelError] = createSignal<string | null>(null);
  const [posterUploading, setPosterUploading] = createSignal(false);
  const [posterError, setPosterError] = createSignal<string | null>(null);

  /** The hotspots as the view shows them: the document's, with a dragged one where the pointer is. */
  const hotspots = createMemo<Hotspot[]>(() => {
    const draft = dragDraft();
    return (scene()?.hotspots ?? []).map((h) => (h.id === draft?.id ? { ...h, position: draft.point.position, normal: draft.point.normal } : h));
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
    setDragDraft(null);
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
      const result = await uploadModel(deps.server(), file, file.name);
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
      const result = await uploadImage(deps.server(), file, name);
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
    if (!view || !target) return;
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

  function dragTo(id: string, point: ModelPoint | null) {
    if (point) setDragDraft({ id, point });
  }

  /** Releasing a dragged hotspot commits where it ended: the whole drag is one undo step. */
  function endDrag() {
    const draft = dragDraft();
    const target = scene();
    setDragDraft(null);
    if (!draft || !target) return;
    deps.commit(moveHotspot(deps.document(), target.id, draft.id, draft.point.position, draft.point.normal));
  }

  const cancelDrag = () => setDragDraft(null);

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
    const centre: [number, number, number] = [0, 1, 2].map((axis) => (bounds.min[axis]! + bounds.max[axis]!) / 2) as [number, number, number];
    const size = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) || 1;
    return { azimuth: 0, polar: 75, distance: size * 1.5, target: centre };
  }

  /** The model's bounds: the loaded model's while the dialog shows it, else what the pipeline measured. */
  function sceneBounds() {
    const target = scene();
    const fromAsset = target ? modelAsset(deps.document(), target)?.model?.bounds : undefined;
    return viewport()?.bounds ?? fromAsset ?? { min: [-1, -1, -1] as [number, number, number], max: [1, 1, 1] as [number, number, number] };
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
    dragging: () => dragDraft() !== null,
    dragTo,
    endDrag,
    cancelDrag,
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
