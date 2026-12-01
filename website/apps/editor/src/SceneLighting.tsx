/**
 * The scene panel's Lights section: the viewer's default sky and sun, or the scene's own rig, which replaces them on
 * the published page and in the 3D view.
 */

import { For, Show } from 'solid-js';
import type { LightingSettings } from '@portfolio-blog/document';
import { SceneNumber, Vec3Fields, type SceneSectionProps } from './scene-fields';
import { MAX_POINT_LIGHTS, addPointLight, initialLighting, patchLighting, removePointLight, setLighting, updatePointLight } from './scene-editing';
import { sceneField } from './scene-state';

/**
 * The scene's own lights, which replace the viewer's defaults on the published page and in the 3D view: light from
 * every side, a sun, and up to eight bulbs, all in the model's space.
 */
export function LightingSection(props: SceneSectionProps) {
  const { api } = props;
  const { FieldError } = api.fields;
  const id = () => props.sceneId;
  const lighting = (): LightingSettings | undefined => api.document().scenes[id()]?.lighting;
  const field = (name: string) => sceneField(id(), `lighting:${name}`);
  const bounds = props.scene.modelBounds;
  const patch = (change: Partial<LightingSettings>) => patchLighting(api.document(), id(), change);
  return (
    <div class="scene-lighting">
      <h3>Lights</h3>
      <label class="checkbox">
        <input
          type="checkbox"
          name="lighting-own"
          checked={lighting() !== undefined}
          onChange={(event) => api.commit(setLighting(api.document(), id(), event.currentTarget.checked ? initialLighting(bounds()) : undefined))}
        />
        Use the scene’s own lights instead of the default sky and sun
      </label>
      <Show when={lighting()}>
        {(rig) => (
          <>
            <SceneNumber api={api} label="Light from every side (0–100)" name="lighting-ambient" field={field('ambient')} value={rig().ambient ?? 0} apply={(ambient) => patch({ ambient })} />
            <label class="checkbox">
              <input
                type="checkbox"
                name="lighting-sun"
                checked={rig().directional !== undefined}
                onChange={(event) => api.commit(patch({ directional: event.currentTarget.checked ? initialLighting(bounds()).directional : undefined }))}
              />
              A sun: parallel light from one direction
            </label>
            <Show when={rig().directional}>
              {(sun) => (
                <>
                  <SceneNumber api={api} label="Sun strength (0–100)" name="sun-intensity" field={field('sun:intensity')} value={sun().intensity} apply={(intensity) => patch({ directional: { ...sun(), intensity } })} />
                  <Vec3Fields api={api} label="From" name="sun-position" field={field('sun:position')} value={sun().position} apply={(position) => patch({ directional: { ...sun(), position } })} />
                  <Vec3Fields api={api} label="Shining" name="sun-direction" field={field('sun:direction')} value={sun().direction} apply={(direction) => patch({ directional: { ...sun(), direction } })} />
                </>
              )}
            </Show>
            {/* Keyed by id (a string compares by value), so editing a light keeps its fields, and focus, in place. */}
            <ul class="scene-lights" aria-label="Point lights">
              <For each={(rig().pointLights ?? []).map((light) => light.id)}>
                {(lightId) => {
                  const light = () => (lighting()?.pointLights ?? []).find((l) => l.id === lightId);
                  return (
                    <Show when={light()}>
                      {(bulb) => (
                        <li>
                          <div class="scene-light-heading">
                            <strong>{lightId}</strong>
                            <button class="button small ghost" aria-label={`Remove ${lightId}`} onClick={() => api.commit(removePointLight(api.document(), id(), lightId))}>✕</button>
                          </div>
                          <SceneNumber api={api} label="Strength (candela, 0–100)" name={`${lightId}-intensity`} field={field(`${lightId}:intensity`)} value={bulb().intensity} apply={(intensity) => updatePointLight(api.document(), id(), lightId, { intensity })} />
                          <Vec3Fields api={api} label="At" name={`${lightId}-position`} field={field(`${lightId}:position`)} value={bulb().position} apply={(position) => updatePointLight(api.document(), id(), lightId, { position })} />
                        </li>
                      )}
                    </Show>
                  );
                }}
              </For>
            </ul>
            <button
              class="button small ghost"
              disabled={(rig().pointLights ?? []).length >= MAX_POINT_LIGHTS}
              onClick={() => api.commit(addPointLight(api.document(), id(), bounds()))}
            >Add point light</button>
            <Show when={Object.keys(rig()).length === 0}>
              <p class="layout-note">No lights set, so the default sky and sun are used.</p>
            </Show>
            <FieldError field={field('')} prefix />
          </>
        )}
      </Show>
    </div>
  );
}
