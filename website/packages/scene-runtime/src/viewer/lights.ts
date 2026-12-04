/**
 * A scene's lights. The author's rig (`Scene3D.lighting`) replaces the defaults entirely, so it can be dark on purpose;
 * without one, a soft sky light and a sun light any model.
 */
import { AmbientLight, DirectionalLight, HemisphereLight, PointLight, Vector3, type Object3D } from 'three';
import type { SceneLighting } from './data.js';

function defaultLights(): Object3D[] {
  const sun = new DirectionalLight(0xffffff, 2);
  sun.position.set(3, 5, 4);
  return [new HemisphereLight(0xffffff, 0x555555, 1.5), sun];
}

/** The lights to add to the scene, in the model's space. */
export function sceneLights(lighting: SceneLighting | null): Object3D[] {
  if (!lighting) return defaultLights();
  const lights: Object3D[] = [];
  if (lighting.ambient > 0) lights.push(new AmbientLight(0xffffff, lighting.ambient));
  const sun = lighting.directional;
  const direction = sun ? new Vector3(...sun.direction) : undefined;
  if (sun && direction && direction.lengthSq() > 0) {
    const light = new DirectionalLight(0xffffff, sun.intensity);
    light.position.set(...sun.position);
    // The target is an object of its own: it has to be in the scene for three to update where it is.
    light.target.position.copy(light.position).add(direction.normalize());
    lights.push(light, light.target);
  }
  for (const bulb of lighting.pointLights) {
    const light = new PointLight(0xffffff, bulb.intensity, 0, 2);
    light.position.set(...bulb.position);
    lights.push(light);
  }
  return lights;
}
