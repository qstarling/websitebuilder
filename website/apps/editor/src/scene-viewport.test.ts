import { THREE } from '@portfolio-blog/scene-runtime/editor';
import { describe, expect, it } from 'vitest';
import { toModelSpace } from './scene-viewport';

/** A unit box at x = 2 inside `root`, hit by a ray straight down from far above (0.25, y, 0.25) of its top. */
function hitBox(root: THREE.Object3D) {
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
  box.position.set(2, 0, 0);
  box.rotation.set(0, 0, Math.PI / 2);
  root.add(box);
  root.updateWorldMatrix(true, true);
  const top = new THREE.Vector3(2.25, 0, 0.25).applyMatrix4(root.matrixWorld);
  const raycaster = new THREE.Raycaster(top.clone().add(new THREE.Vector3(0, 100, 0)), new THREE.Vector3(0, -1, 0));
  return raycaster.intersectObject(root, true)[0]!;
}

describe('toModelSpace', () => {
  it('is the world point and face normal when the model is not moved', () => {
    const root = new THREE.Group();
    const point = toModelSpace(hitBox(root), root);
    point.position.forEach((value, axis) => expect(value).toBeCloseTo([2.25, 0.5, 0.25][axis]!, 6));
    // The box is turned a quarter about Z, so its local +X face is the one facing up.
    point.normal!.forEach((value, axis) => expect(value).toBeCloseTo([0, 1, 0][axis]!, 6));
  });

  it('undoes the model root’s own transform, so a hotspot stays on the model wherever it is shown', () => {
    const root = new THREE.Group();
    root.position.set(10, -3, 4);
    root.scale.set(2, 0.5, 2);
    root.rotation.set(0, Math.PI / 3, 0);
    const point = toModelSpace(hitBox(root), root);
    point.position.forEach((value, axis) => expect(value).toBeCloseTo([2.25, 0.5, 0.25][axis]!, 6));
    point.normal!.forEach((value, axis) => expect(value).toBeCloseTo([0, 1, 0][axis]!, 6));
  });
});
