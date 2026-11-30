/**
 * The Properties panel's section for a 3D element: which scene it shows, the model and poster, the description, the
 * camera (start view, limits) and how the scene behaves, its hotspots and keybindings (`SceneHotspots.tsx`), and the
 * button that opens the live 3D view (`SceneDialog.tsx`). Everything here works without three.js; only the dialog
 * and the reading-order command load it. Edits go through the editor's commit path, so they are validated and
 * undoable, and a run of typing in one field is one step.
 *
 * Loaded on its own chunk (Inspector.tsx uses `lazy`) the first time a 3D element is selected.
 */

import { For, Show, onCleanup, type JSX } from 'solid-js';
import { getSceneReferenceIssues, type CameraLimits, type Node, type SceneControls, type SiteDocument } from '@portfolio-blog/document';
import { ACCEPTED_IMAGE_TYPES, ACCEPTED_MODEL_TYPES, describeAsset, thumbnailUrl } from './assets.js';
import { REVERTED_MESSAGE } from './field-errors';
import type { InspectorApi } from './Inspector';
import { numberFrom } from './inspector-state';
import { SceneDialog } from './SceneDialog';
import {
  DEFAULT_CONTROLS,
  clearStartView,
  describeModel,
  describeSceneIssue,
  initialLimits,
  model3dProperties,
  modelAsset,
  patchControls,
  patchLimits,
  posterAsset,
  removePoster,
  setAzimuthRange,
  setCamera,
  setDescription,
  setLimits,
  newScene,
  setModelLabel,
  showScene,
} from './scene-editing';
import { SceneHotspots } from './SceneHotspots';
import { cameraGroup, createSceneEditor, sceneField, type SceneEditor } from './scene-state';

/** What the scene's sections need: the editor, the panel's API, and how to name and edit a field. */
export interface SceneSectionProps {
  api: InspectorApi;
  scene: SceneEditor;
  sceneId: string;
}

/**
 * A number field of the scene. A value that is not a number, or that the document refuses (out of its range), is put
 * back to what is saved, with the reason beside the field.
 */
export function SceneNumber(props: {
  api: InspectorApi;
  label: string;
  name: string;
  field: string;
  value: number | undefined;
  step?: string;
  apply(value: number): SiteDocument | null;
}): JSX.Element {
  const { api } = props;
  return (
    <label>{props.label}
      <input
        type="number"
        name={props.name}
        step={props.step ?? 'any'}
        value={props.value ?? ''}
        aria-invalid={api.fields.isInvalid(props.field)}
        onChange={(event) => {
          const input = event.currentTarget;
          const value = numberFrom(input.value);
          if (value !== undefined && api.contentApi.editField(props.field, props.apply(value))) return;
          input.value = String(props.value ?? '');
          if (value === undefined) api.fields.set({ field: props.field, message: REVERTED_MESSAGE });
        }}
      />
    </label>
  );
}

export default function ScenePanel(props: { api: InspectorApi; node: Node }) {
  const { api } = props;
  const { FieldError } = api.fields;
  const scene = createSceneEditor({
    document: api.document,
    selectedNode: () => props.node,
    commit: api.commit,
    tryCommit: api.scene.tryCommit,
    setStatus: api.scene.setStatus,
    server: api.assets.server,
    dialogChanged: api.scene.dialogChanged,
  });
  onCleanup(scene.closeDialog);
  const nodeId = () => props.node.id;
  const label = () => model3dProperties(props.node)?.label ?? '';
  const labelField = () => `model3d:${nodeId()}:label`;
  const scenes = () => Object.values(api.document().scenes);

  return (
    <div class="property-section scene-panel">
      <h3>3D scene</h3>
      <label>Label <small>what screen readers call the scene</small>
        <input
          name="scene-label"
          value={label()}
          aria-invalid={api.fields.isInvalid(labelField())}
          onInput={(event) => api.contentApi.editField(labelField(), setModelLabel(api.document(), nodeId(), event.currentTarget.value), { node: nodeId() })}
          onChange={(event) => api.fields.revertIfInvalid(labelField(), event.currentTarget, label())}
        />
        <FieldError field={labelField()} />
      </label>
      <Show when={scenes().length > 0}>
        <label>Scene
          <select
            name="scene-id"
            value={scene.scene()?.id ?? ''}
            onChange={(event) => api.commit(showScene(api.document(), nodeId(), event.currentTarget.value), { check: { node: nodeId() } })}
          >
            <Show when={!scene.scene()}><option value="">None yet</option></Show>
            <For each={scenes()}>
              {(item) => {
                const model = () => modelAsset(api.document(), item);
                return <option value={item.id}>{item.id}{model() ? ` · ${describeModel(model()!).split(' · ')[0]}` : ''}</option>;
              }}
            </For>
          </select>
        </label>
      </Show>
      <Show when={!scene.scene()}>
        <p class="layout-note">
          This 3D element shows no scene yet. {scenes().length > 0 ? 'Pick one above, start a new one,' : 'Start a new one,'} or upload a model to make one.
        </p>
        <button class="button small" onClick={() => api.commit(newScene(api.document(), nodeId()))}>New scene</button>
      </Show>
      <ModelUpload api={api} scene={scene} />
      <Show when={scene.scene()}>
        {(current) => (
          <>
            <button class="button small" onClick={scene.openDialog} disabled={!modelAsset(api.document(), current())}>Open 3D view…</button>
            <Show when={scene.status() === 'failed'}>
              <p class="layout-note">The 3D view could not load. The fields below still work. Reload the page to try again.</p>
            </Show>
            <PosterSection api={api} scene={scene} sceneId={current().id} />
            <DescriptionField api={api} scene={scene} sceneId={current().id} />
            <CameraSection api={api} scene={scene} sceneId={current().id} />
            <ControlsSection api={api} scene={scene} sceneId={current().id} />
            <SceneHotspots api={api} scene={scene} sceneId={current().id} />
            <SceneIssues api={api} sceneId={current().id} nodeId={nodeId()} />
            <Show when={scene.dialogOpen()}>
              <SceneDialog api={api} scene={scene} sceneId={current().id} />
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

/** The model, and uploading one: a new 3D element gets its scene from its first model. */
function ModelUpload(props: { api: InspectorApi; scene: SceneEditor }) {
  const { api, scene } = props;
  const model = () => {
    const current = scene.scene();
    return current ? modelAsset(api.document(), current) : undefined;
  };
  return (
    <div class="scene-model">
      <Show
        when={model()}
        fallback={<p class="layout-note">Upload a glTF or GLB model to show here. The asset pipeline checks it and optimises it into one small GLB.</p>}
      >
        {(asset) => <p class="scene-asset" data-testid="scene-model">{describeModel(asset())}</p>}
      </Show>
      <label class="button small upload-button" classList={{ disabled: scene.modelUploading() }}>
        {scene.modelUploading() ? 'Optimizing…' : model() ? 'Replace model…' : 'Upload model…'}
        <input
          type="file"
          name="model-file"
          accept={ACCEPTED_MODEL_TYPES}
          disabled={scene.modelUploading()}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void scene.uploadModelFile(file);
          }}
        />
      </label>
      <Show when={scene.modelError()}>{(message) => <p class="field-error" role="alert" data-testid="model-error">{message()}</p>}</Show>
    </div>
  );
}

function PosterSection(props: SceneSectionProps) {
  const { api, scene } = props;
  const poster = () => {
    const current = scene.scene();
    return current ? posterAsset(api.document(), current) : undefined;
  };
  return (
    <div class="scene-poster">
      <h3>Poster <small>shown until the model loads, and where it cannot</small></h3>
      <Show when={poster()} fallback={<p class="layout-note">No poster: the scene shows an empty box until the model loads. Capture one in the 3D view, or upload an image.</p>}>
        {(asset) => (
          <div class="image-current">
            <img src={thumbnailUrl(asset())} alt="" />
            <span data-testid="scene-poster">{describeAsset(asset())}</span>
          </div>
        )}
      </Show>
      <label class="button small upload-button" classList={{ disabled: scene.posterUploading() }}>
        {scene.posterUploading() ? 'Optimizing…' : poster() ? 'Replace poster…' : 'Upload poster…'}
        <input
          type="file"
          name="poster-file"
          accept={ACCEPTED_IMAGE_TYPES}
          disabled={scene.posterUploading()}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void scene.uploadPoster(file, file.name);
          }}
        />
      </label>{' '}
      <Show when={poster()}>
        <button class="button small ghost" onClick={() => api.commit(removePoster(api.document(), props.sceneId))}>Remove poster</button>
      </Show>
      <Show when={scene.posterError()}>{(message) => <p class="field-error" role="alert">{message()}</p>}</Show>
    </div>
  );
}

function DescriptionField(props: SceneSectionProps) {
  const { api } = props;
  const { FieldError } = api.fields;
  const field = () => sceneField(props.sceneId, 'description');
  const saved = () => api.document().scenes[props.sceneId]?.description ?? '';
  return (
    <label>Description <small>shown under the scene</small>
      <textarea
        name="scene-description"
        rows="3"
        value={saved()}
        aria-invalid={api.fields.isInvalid(field())}
        onInput={(event) => api.contentApi.editField(field(), setDescription(api.document(), props.sceneId, event.currentTarget.value))}
        onChange={(event) => api.fields.revertIfInvalid(field(), event.currentTarget, saved())}
      />
      <FieldError field={field()} />
    </label>
  );
}

/** The camera's type and field of view, its start view, and how far visitors may move it. */
function CameraSection(props: SceneSectionProps) {
  const { api } = props;
  const { FieldError } = api.fields;
  const id = () => props.sceneId;
  const camera = () => api.document().scenes[id()]?.camera;
  const limits = () => camera()?.limits;
  const field = (name: string) => sceneField(id(), name);
  const bounds = () => {
    const current = api.document().scenes[id()];
    return current ? modelAsset(api.document(), current)?.model?.bounds : undefined;
  };
  const limitNumber = (key: keyof Omit<CameraLimits, 'pan' | 'zoom'>, label: string) => (
    <SceneNumber api={api} label={label} name={`limit-${key}`} field={field(`limits:${key}`)} value={limits()?.[key]} apply={(value) => patchLimits(api.document(), id(), { [key]: value })} />
  );
  const azimuth = () => (limits()?.minAzimuth !== undefined ? [limits()!.minAzimuth!, limits()!.maxAzimuth!] as const : null);
  return (
    <div class="scene-camera">
      <h3>Camera</h3>
      <div class="field-grid">
        <label>Type
          <select
            name="camera-type"
            value={camera()?.type ?? 'perspective'}
            onChange={(event) => api.commit(setCamera(api.document(), id(), { type: event.currentTarget.value === 'orthographic' ? 'orthographic' : 'perspective' }), { group: cameraGroup(id()) })}
          >
            <option value="perspective">Perspective</option>
            <option value="orthographic">Orthographic</option>
          </select>
        </label>
        <SceneNumber api={api} label="Field of view °" name="camera-fov" field={field('fov')} value={camera()?.fov ?? 45} apply={(fov) => setCamera(api.document(), id(), { fov })} />
      </div>
      <FieldError field={field('fov')} />
      <p class="layout-note" data-testid="start-view">
        {camera()?.position ? `Starts at ${camera()!.position!.map((v) => v.toFixed(2)).join(', ')}, looking at ${(camera()!.target ?? [0, 0, 0]).map((v) => v.toFixed(2)).join(', ')}.` : 'Starts fitted to the model. Set another start view in the 3D view.'}
      </p>
      <Show when={camera()?.position}>
        <button class="button small ghost" onClick={() => api.commit(clearStartView(api.document(), id()), { group: cameraGroup(id()) })}>Fit to the model instead</button>
      </Show>
      <label class="checkbox">
        <input type="checkbox" name="limits-on" checked={limits() !== undefined} onChange={(event) => api.commit(setLimits(api.document(), id(), event.currentTarget.checked ? initialLimits(bounds()) : undefined))} />
        Limit how visitors move the camera
      </label>
      <Show when={limits()}>
        {(current) => (
          <>
            <div class="field-grid">
              {limitNumber('minDistance', 'Nearest')}
              {limitNumber('maxDistance', 'Farthest')}
              {limitNumber('minPolar', 'Highest ° (0 is above)')}
              {limitNumber('maxPolar', 'Lowest ° (180 is below)')}
            </div>
            <label class="checkbox">
              <input type="checkbox" name="limits-azimuth" checked={azimuth() !== null} onChange={(event) => api.commit(setAzimuthRange(api.document(), id(), event.currentTarget.checked ? [-90, 90] : null))} />
              Limit how far round visitors can turn
            </label>
            <Show when={azimuth()}>
              <div class="field-grid">
                {limitNumber('minAzimuth', 'From °')}
                {limitNumber('maxAzimuth', 'To °')}
              </div>
            </Show>
            <label class="checkbox">
              <input type="checkbox" name="limits-pan" checked={current().pan} onChange={(event) => api.commit(patchLimits(api.document(), id(), { pan: event.currentTarget.checked }))} />
              Visitors can pan
            </label>
            <label class="checkbox">
              <input type="checkbox" name="limits-zoom" checked={current().zoom} onChange={(event) => api.commit(patchLimits(api.document(), id(), { zoom: event.currentTarget.checked }))} />
              Visitors can zoom
            </label>
          </>
        )}
      </Show>
      <FieldError field={field('limits:')} prefix />
    </div>
  );
}

/** How the published scene behaves: rotation, gliding, and when it loads. */
function ControlsSection(props: SceneSectionProps) {
  const { api } = props;
  const { FieldError } = api.fields;
  const id = () => props.sceneId;
  const controls = (): SceneControls => api.document().scenes[id()]?.controls ?? DEFAULT_CONTROLS;
  const field = (name: string) => sceneField(id(), `controls:${name}`);
  const patch = (change: Partial<SceneControls>) => patchControls(api.document(), id(), change);
  return (
    <div class="scene-controls">
      <h3>Behaviour</h3>
      <label class="checkbox">
        <input type="checkbox" name="auto-rotate" checked={controls().autoRotate} onChange={(event) => api.commit(patch({ autoRotate: event.currentTarget.checked }))} />
        Turn slowly until the visitor interacts (never with reduced motion; a pause button is shown)
      </label>
      <div class="field-grid">
        <SceneNumber api={api} label="Turn speed °/s" name="auto-rotate-speed" field={field('speed')} value={controls().autoRotateSpeed} apply={(autoRotateSpeed) => patch({ autoRotateSpeed })} />
        <SceneNumber api={api} label="Glide (0–1)" name="damping" step="0.05" field={field('damping')} value={controls().damping} apply={(damping) => patch({ damping })} />
      </div>
      <FieldError field={field('')} prefix />
      <label>Load the model
        <select name="load" value={controls().load} onChange={(event) => api.commit(patch({ load: event.currentTarget.value === 'interaction' ? 'interaction' : 'visible' }))}>
          <option value="visible">When it nears the screen</option>
          <option value="interaction">When the visitor presses “View in 3D”</option>
        </select>
      </label>
    </div>
  );
}

/** What does not hold in the scene's references: a missing model or poster, crossed limits, stray hotspots. */
function SceneIssues(props: { api: InspectorApi; sceneId: string; nodeId: string }) {
  const issues = () => getSceneReferenceIssues(props.api.document()).filter((issue) => issue.sceneId === props.sceneId || issue.nodeId === props.nodeId);
  return (
    <Show when={issues().length > 0}>
      <ul class="scene-issues" aria-label="Problems with this scene">
        <For each={issues()}>{(issue) => <li class="layout-note danger-note">{describeSceneIssue(issue, props.api.document().scenes[props.sceneId])}</li>}</For>
      </ul>
    </Show>
  );
}
