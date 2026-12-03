/**
 * @packageDocumentation
 * What a published page needs to show a 3D scene. The files themselves (the boot script, the viewer and the Wasm) come
 * from `@portfolio-blog/scene-runtime/files`; the editor's three.js and the module, as a .wasm file of its own, from
 * `@portfolio-blog/scene-runtime/editor`. This entry has the typed API of the scene-interaction module.
 */
export {
  PROTOCOL,
  SCENE_ACTIONS,
  SceneInteraction,
  WasmJsonError,
  type Bounds,
  type CameraLimits,
  type CameraPose,
  type CameraSettings,
  type CameraState,
  type HotspotPoint,
  type KeyPress,
  type LimitIssue,
  type ProjectedHotspot,
  type Projection,
  type ResolvedKey,
  type SceneAction,
  type StepInput,
  type StepOptions,
  type StepRequest,
  type StepResult,
  type Vec3,
  type View,
  type Viewport,
} from './interaction.js';
export { loadSceneInteraction } from './load.js';
