/**
 * The contract between the renderer and the scene viewer (packages/scene-runtime): the JSON the renderer writes into
 * a scene's `<script type="application/json" class="pb-scene-data">`. Everything the viewer needs that the markup
 * does not already say: links, labels and descriptions stay in the markup, where they work without JavaScript.
 */

import type { HotspotAction, SceneView as SchemaSceneView, Vec3 } from '@portfolio-blog/schema-ts';

/** The schema's own types, under the names the viewer reads them by. */
export type SceneVec3 = Vec3;
/** Where a camera should end up: a navigation hotspot's view or a `setView` action's. Angles in degrees. */
export type SceneView = SchemaSceneView;
/** What a button hotspot does: a closed set, so a page never runs anything the document names. */
export type SceneHotspotAction = HotspotAction;

export interface SceneHotspotData {
  /** Matches the `data-pb-hotspot-id` of the hotspot's `<li>`. */
  id: string;
  /** In the model's space: the default scene, after node transforms. */
  position: SceneVec3;
  /** Which way the surface faces, for hiding a hotspot on the far side of the model. */
  normal?: SceneVec3;
  /** A navigation hotspot's view. */
  view?: SceneView;
  /** A button hotspot's action. */
  action?: SceneHotspotAction;
}

export interface SceneLighting {
  /** 0 when not set. */
  ambient: number;
  directional: { intensity: number; position: SceneVec3; direction: SceneVec3 } | null;
  pointLights: { intensity: number; position: SceneVec3 }[];
}

export interface SceneData {
  version: 1;
  sceneId: string;
  /** The GLB to load. */
  model: string;
  /** The scene-interaction Wasm module. */
  wasm: string;
  camera: { type: 'perspective' | 'orthographic'; fov?: number; position?: SceneVec3; target?: SceneVec3 } | null;
  limits: {
    minDistance?: number;
    maxDistance?: number;
    minPolar?: number;
    maxPolar?: number;
    minAzimuth?: number;
    maxAzimuth?: number;
    pan?: boolean;
    zoom?: boolean;
  } | null;
  controls: {
    autoRotate: boolean;
    /** Degrees per second. */
    autoRotateSpeed: number;
    /** 0 to 1: how long the camera keeps gliding after input. */
    damping: number;
    /** `interaction` waits for a "View in 3D" button instead of loading when the scene nears the viewport. */
    load: 'visible' | 'interaction';
  };
  /** `event.code` to action name. */
  keybindings: Record<string, string>;
  /** The scene's own lights, replacing the viewer's defaults; `null` keeps the defaults. In the model's space. */
  lighting: SceneLighting | null;
  /** In authored order, which is the tab order. */
  hotspots: SceneHotspotData[];
}
