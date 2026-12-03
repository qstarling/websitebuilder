/**
 * The 3D view of a scene, in a modal dialog: the model drawn live, the camera moved as visitors will move it, and
 * the commands that need to see it: setting the start view, framing the model, placing and dragging hotspots, and
 * capturing a poster. It is a native `<dialog>` opened with showModal, so the rest of the editor is inert; Tab and
 * Shift+Tab cycle through its controls, and Escape leaves place mode, or closes it.
 */

import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from 'solid-js';
import { DEFAULT_SCENE_CONTROLS, sceneLighting } from '@portfolio-blog/renderer';
import type { InspectorApi } from './Inspector';
import { model3dProperties, modelAsset } from './scene-editing';
import type { SceneEditor } from './scene-state';
import type { ProjectedHotspot } from './scene-viewport';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]';
/** How far, in px, a press on a hotspot marker must move before it is a drag rather than a click. */
const DRAG_THRESHOLD = 3;

export function SceneDialog(props: { api: InspectorApi; scene: SceneEditor; sceneId: string }) {
  const { api, scene } = props;
  let dialog!: HTMLDialogElement;
  let stage!: HTMLDivElement;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  /** When Escape was last handled as a key, so the dialog's own cancel event for it is not handled twice. */
  let lastEscape = -Infinity;

  const current = () => api.document().scenes[props.sceneId];
  const label = () => model3dProperties(scene.node())?.label ?? props.sceneId;
  const modelUrl = createMemo(() => {
    const target = current();
    return target ? modelAsset(api.document(), target)?.url : undefined;
  });
  const labels = createMemo(() => new Map(scene.hotspots().map((hotspot) => [hotspot.id, hotspot.label])));
  const selectedLabel = () => {
    const id = scene.selectedHotspot();
    return id === null ? undefined : labels().get(id);
  };
  const projected = createMemo(() => new Map<string, ProjectedHotspot>(scene.projected().map((p) => [p.id, p])));

  onMount(() => {
    dialog.showModal();
    stage.focus();
  });
  onCleanup(() => {
    // The dialog also goes when its scene does (an undo of the upload that made it): the editor must hear that it
    // closed, or its shortcuts would stay off.
    scene.closeDialog();
    // Closing a modal dialog puts focus back where it was; the opener may be gone, so it is placed after that.
    if (dialog.open) dialog.close();
    // Without the opener, the panel's first button (not a text field, where the editor's shortcuts would not apply).
    // The panel may be re-rendering for the change that removed the scene, so this waits until it has.
    queueMicrotask(() => (opener?.isConnected ? opener : document.querySelector<HTMLElement>('.scene-panel button'))?.focus());
  });

  // The view, made once three.js has loaded and remade only when the model changes: edits reach it below.
  createEffect(on([scene.tools, modelUrl], ([tools, url]) => {
    if (!tools || !url || !untrack(current)) return;
    setLoadError(null);
    let view: InstanceType<typeof tools.SceneViewport>;
    try {
      view = new tools.SceneViewport(stage, tools.interaction, untrack(viewportData), { frame: (hotspots) => scene.setProjected(hotspots) });
    } catch (error) {
      // three throws when the browser gives it no WebGL context; the panel's fields still work.
      console.error(error);
      setLoading(false);
      setLoadError('This browser cannot draw the 3D view: WebGL is not available.');
      return;
    }
    scene.setViewport(view);
    setLoading(true);
    view.load(url).then(() => setLoading(false), (error: unknown) => {
      setLoading(false);
      setLoadError(error instanceof Error ? error.message : String(error));
    });
    onCleanup(() => {
      scene.setViewport(null);
      view.dispose();
    });
  }));

  function viewportData() {
    const target = current()!;
    return {
      camera: target.camera,
      limits: target.camera.limits,
      damping: (target.controls ?? DEFAULT_SCENE_CONTROLS).damping,
      keybindings: target.keybindings,
      // As the renderer writes them for the published viewer, so the view is lit as the page will be.
      lighting: sceneLighting(target.lighting),
      hotspots: scene.hotspots(),
    };
  }

  // Every change to the scene (an edit, an undo, a drag in progress) reaches the view.
  createEffect(() => {
    const view = scene.viewport();
    if (view && current()) view.update(viewportData());
  });

  function escape() {
    if (scene.dragging()) scene.cancelDrag();
    else if (scene.placing()) scene.setPlacing(false);
    else scene.closeDialog();
  }

  /** Tab and Shift+Tab wrap round the dialog's controls, so focus never leaves it while it is open. */
  function trapTab(event: KeyboardEvent) {
    const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    const inField = event.target instanceof Element && event.target.closest('input, textarea, select') !== null;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      lastEscape = performance.now();
      escape();
    } else if (event.key === 'Tab') {
      trapTab(event);
    } else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'z' && !inField) {
      // The editor's own shortcuts wait while a dialog is open; undo here is the dialog's.
      event.preventDefault();
      if (event.shiftKey) api.scene.redo();
      else api.scene.undo();
    }
  }

  function onStageKey(event: KeyboardEvent) {
    if (event.target !== stage) return;
    if (scene.placing() && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      scene.place(scene.viewport()?.pickCentre() ?? null);
      return;
    }
    scene.viewport()?.key(event);
  }

  /** Whether the model is shown, so the commands that need it (framing, posters, placing) can run. */
  const viewReady = () => scene.viewport() !== null && !loading() && loadError() === null;

  function onStageClick(event: MouseEvent) {
    const view = scene.viewport();
    if (!scene.placing() || !view || event.target !== view.canvas || view.dragged) return;
    scene.place(view.pick(event.clientX, event.clientY));
  }

  return (
    <dialog
      ref={dialog}
      class="modal scene-dialog"
      aria-labelledby="scene-dialog-title"
      aria-describedby="scene-dialog-help"
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        // Escape was handled as a key; any other request to close (a system back gesture) closes.
        if (performance.now() - lastEscape > 200) scene.closeDialog();
      }}
    >
      <div class="modal-heading">
        <h2 id="scene-dialog-title">3D view: {label()}</h2>
        <button class="icon-button" aria-label="Close" onClick={scene.closeDialog}>×</button>
      </div>
      <div class="scene-dialog-toolbar">
        <button class="button small" aria-pressed={scene.placing()} disabled={!viewReady()} onClick={() => scene.setPlacing(!scene.placing())}>Place hotspot</button>
        <button class="button small" disabled={!viewReady()} onClick={scene.setStartView}>Set start view</button>
        <button class="button small ghost" disabled={!viewReady()} onClick={() => scene.viewport()?.frameModel()}>Frame model</button>
        <button class="button small ghost" disabled={!viewReady()} onClick={() => scene.viewport()?.goToStartView()}>Go to start view</button>
        {/* aria-disabled rather than disabled while uploading: a disabled button drops focus to the page, where Escape
            no longer reaches this dialog and clears the editor's selection instead. */}
        <button
          class="button small ghost"
          disabled={!viewReady()}
          aria-disabled={scene.posterUploading() ? 'true' : undefined}
          onClick={() => void scene.capturePoster()}
        >
          {scene.posterUploading() ? 'Uploading poster…' : 'Capture poster'}
        </button>
        <Show when={selectedLabel()}>
          {(picked) => (
            <button class="button small ghost" disabled={!viewReady()} onClick={scene.moveToCentre}>
              Move “{picked()}” to the middle of the view
            </button>
          )}
        </Show>
        <Show when={scene.hotspotWithView()}>
          {(hotspot) => (
            <button class="button small ghost" disabled={!viewReady()} onClick={scene.useViewForHotspot}>
              Use this view for “{hotspot().label}”
            </button>
          )}
        </Show>
        <button class="button small ghost" onClick={api.scene.undo}>Undo</button>
      </div>
      <div
        ref={stage}
        class="scene-stage"
        classList={{ placing: scene.placing() }}
        tabindex="0"
        role="application"
        aria-roledescription="3D view"
        aria-label={`${label()}${scene.placing() ? ', placing a hotspot' : ''}`}
        aria-describedby="scene-dialog-help"
        aria-busy={loading()}
        onKeyDown={onStageKey}
        onClick={onStageClick}
      >
        {/* Keyed by id (a string compares by value), so a marker being dragged stays the same element, and keeps
            its pointer capture, while its hotspot is redrawn under the pointer. */}
        <For each={scene.hotspots().map((hotspot) => hotspot.id)}>
          {(id) => <Marker scene={scene} id={id} label={labels().get(id) ?? id} at={projected().get(id)} />}
        </For>
        <Show when={scene.status() === 'loading' || (loading() && !loadError())}>
          <p class="scene-stage-note" role="status">Loading the 3D view…</p>
        </Show>
        <Show when={scene.status() === 'failed'}>
          <p class="scene-stage-note field-error" role="alert">The 3D tools could not load. Reload the page to try again.</p>
        </Show>
        <Show when={loadError()}>{(message) => <p class="scene-stage-note field-error" role="alert">{message()}</p>}</Show>
      </div>
      <p id="scene-dialog-help" class="layout-note scene-dialog-help">
        Drag to orbit, Shift+drag to pan, and scroll to zoom; with the view focused, the arrow keys orbit, Shift and the
        arrows pan, + and - zoom, and Home goes back to the start view. In place mode, click the model, or press Enter to
        place a hotspot in the middle of the view. Drag a hotspot to move it, or pick it and move it to the middle of
        the view. Escape cancels a drag, leaves place mode, then closes.
      </p>
      <Show when={scene.posterError()}>{(message) => <p class="field-error scene-dialog-help" role="alert">{message()}</p>}</Show>
    </dialog>
  );
}

/**
 * A hotspot over the view. Clicking it picks it in the panel; dragging it moves it over the model, and releasing
 * commits the move as one undo step.
 */
function Marker(props: { scene: SceneEditor; id: string; label: string; at: ProjectedHotspot | undefined }) {
  const { scene } = props;
  /** The press on the marker, and the drag it became once it moved far enough. */
  let press: { x: number; y: number; drag: number | null } | null = null;
  return (
    <button
      type="button"
      class="scene-marker"
      classList={{ selected: scene.selectedHotspot() === props.id, dim: props.at !== undefined && (!props.at.inFrustum || !props.at.facing) }}
      data-hotspot-id={props.id}
      hidden={props.at === undefined}
      style={{ transform: props.at ? `translate(${props.at.x.toFixed(1)}px, ${props.at.y.toFixed(1)}px) translate(-50%, -50%)` : undefined }}
      aria-label={props.label}
      aria-pressed={scene.selectedHotspot() === props.id}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        press = { x: event.clientX, y: event.clientY, drag: null };
      }}
      onPointerMove={(event) => {
        if (!press) return;
        if (press.drag === null) {
          if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
          press.drag = scene.startDrag(props.id);
        }
        // After Escape cancelled the drag, its number is stale and the move does nothing.
        scene.dragTo(press.drag, scene.viewport()?.pick(event.clientX, event.clientY) ?? null);
      }}
      onPointerUp={() => {
        if (press?.drag != null) scene.endDrag(press.drag);
        press = null;
      }}
      onPointerCancel={() => {
        press = null;
        scene.cancelDrag();
      }}
      onClick={(event) => {
        event.stopPropagation();
        scene.setSelectedHotspot(props.id);
      }}
    >
      <span aria-hidden="true">●</span>
    </button>
  );
}
