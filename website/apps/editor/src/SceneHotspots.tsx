/**
 * The scene panel's hotspots and keybindings. Hotspots are a list in tab order, which can be reordered or sorted in
 * reading order, with the selected one's fields below; they are placed and moved in the 3D view. The keybinding
 * table takes a key by pressing it, and says why a key cannot be bound.
 */

import { For, Show, createSignal } from 'solid-js';
import { moveHotspot, removeHotspot, reorderHotspot, updateHotspot, type Hotspot, type HotspotAction, type SceneAction } from '@portfolio-blog/document';
import {
  ACTION_LABELS,
  ACTION_TYPES,
  SCENE_ACTIONS,
  DISPATCH_NAME,
  HOTSPOT_TYPES,
  actionOfType,
  checkKey,
  keyLabel,
  replaceHotspot,
  retypeHotspot,
  setHotspotDescription,
  setKeybinding,
} from './scene-editing';
import { Vec3Fields, type SceneSectionProps } from './scene-fields';
import { hotspotField, sceneField } from './scene-state';

const TYPE_LABELS: Record<Hotspot['type'], string> = {
  info: 'Info: shows its description',
  link: 'Link: goes to an address',
  button: 'Button: runs an action',
  navigation: 'Navigation: turns the camera to a view',
};

const ACTION_TYPE_LABELS: Record<HotspotAction['type'], string> = {
  frame: 'Turn the camera to this hotspot',
  setView: 'Turn the camera to a view',
  resetCamera: 'Reset the camera',
  toggleAutoRotate: 'Start or stop rotating',
  dispatch: 'Tell the page (a pb-scene-action event)',
};

export function SceneHotspots(props: SceneSectionProps) {
  const { api, scene } = props;
  const id = () => props.sceneId;
  const hotspots = () => api.document().scenes[id()]?.hotspots ?? [];
  const selected = () => hotspots().find((h) => h.id === scene.selectedHotspot()) ?? null;
  const move = (hotspotId: string, index: number) => api.commit(reorderHotspot(api.document(), id(), hotspotId, index));
  function remove(hotspot: Hotspot) {
    if (!api.commit(removeHotspot(api.document(), id(), hotspot.id))) return;
    if (scene.selectedHotspot() === hotspot.id) scene.setSelectedHotspot(null);
    api.contentApi.removed(`Hotspot “${hotspot.label}” deleted`);
  }
  return (
    <div class="scene-hotspots">
      <h3>Hotspots <small>in tab order</small></h3>
      <ul class="vector-shape-list" aria-label="Hotspots">
        <For each={hotspots()} fallback={<li class="layout-note">No hotspots yet. Open the 3D view and use “Place hotspot”.</li>}>
          {(hotspot, index) => (
            <li classList={{ selected: scene.selectedHotspot() === hotspot.id }}>
              <button class="vector-shape-name" aria-pressed={scene.selectedHotspot() === hotspot.id} onClick={() => scene.setSelectedHotspot(hotspot.id)}>
                {hotspot.label} <small>{hotspot.type}</small>
              </button>
              <button class="button small ghost" aria-label={`Move ${hotspot.label} earlier`} disabled={index() === 0} onClick={() => move(hotspot.id, index() - 1)}>↑</button>
              <button class="button small ghost" aria-label={`Move ${hotspot.label} later`} disabled={index() === hotspots().length - 1} onClick={() => move(hotspot.id, index() + 1)}>↓</button>
              <button class="button small ghost" aria-label={`Delete ${hotspot.label}`} onClick={() => remove(hotspot)}>✕</button>
            </li>
          )}
        </For>
      </ul>
      <Show when={hotspots().length > 1}>
        <button class="button small ghost" disabled={scene.status() === 'loading'} onClick={() => void scene.sortInReadingOrder()}>Sort in reading order</button>
      </Show>
      <Show when={selected()}>{(hotspot) => <HotspotFields {...props} hotspot={hotspot()} />}</Show>
      <Keybindings {...props} />
    </div>
  );
}

/** The selected hotspot's label, type, and what its type needs. */
function HotspotFields(props: SceneSectionProps & { hotspot: Hotspot }) {
  const { api, scene } = props;
  const { FieldError } = api.fields;
  const hotspot = () => props.hotspot;
  const field = (name: string) => hotspotField(props.sceneId, hotspot().id, name);
  const edit = (name: string, change: Partial<Omit<Hotspot, 'id'>>) =>
    api.contentApi.editField(field(name), updateHotspot(api.document(), props.sceneId, hotspot().id, change));
  const replace = (next: Hotspot) => api.commit(replaceHotspot(api.document(), props.sceneId, next));
  const action = () => hotspot().action;
  return (
    <div class="vector-shape-fields hotspot-fields">
      <h3>{hotspot().label}</h3>
      <label>Label
        <input
          name="hotspot-label"
          value={hotspot().label}
          aria-invalid={api.fields.isInvalid(field('label'))}
          onInput={(event) => edit('label', { label: event.currentTarget.value })}
          onChange={(event) => api.fields.revertIfInvalid(field('label'), event.currentTarget, hotspot().label)}
        />
        <FieldError field={field('label')} />
      </label>
      {/* Where it is on the model, for moving it without a pointer; each axis is its own undo step. */}
      <Vec3Fields
        api={api}
        label="Position"
        name="hotspot-position"
        field={field('position')}
        value={hotspot().position}
        apply={(position) => moveHotspot(api.document(), props.sceneId, hotspot().id, position, hotspot().normal)}
      />
      <FieldError field={field('position')} prefix />
      <label>Type
        <select name="hotspot-type" value={hotspot().type} onChange={(event) => replace(retypeHotspot(hotspot(), event.currentTarget.value as Hotspot['type'], scene.currentView()))}>
          <For each={HOTSPOT_TYPES}>{(type) => <option value={type}>{TYPE_LABELS[type]}</option>}</For>
        </select>
      </label>
      <Show when={hotspot().type === 'link'}>
        <label>Address
          <input
            name="hotspot-url"
            value={hotspot().url ?? ''}
            placeholder="/about or https://…"
            aria-invalid={api.fields.isInvalid(field('url'))}
            onInput={(event) => edit('url', { url: event.currentTarget.value })}
            onChange={(event) => api.fields.revertIfInvalid(field('url'), event.currentTarget, hotspot().url ?? '')}
          />
          <FieldError field={field('url')} />
        </label>
      </Show>
      <label>Description <small>{hotspot().type === 'info' ? 'shown when it is opened' : 'not shown for this type'}</small>
        <textarea
          name="hotspot-description"
          rows="3"
          value={hotspot().description ?? ''}
          aria-invalid={api.fields.isInvalid(field('description'))}
          onInput={(event) => api.contentApi.editField(field('description'), setHotspotDescription(api.document(), props.sceneId, hotspot(), event.currentTarget.value))}
        />
        <FieldError field={field('description')} />
      </label>
      <Show when={hotspot().type === 'navigation' || action()?.type === 'setView'}>
        <p class="layout-note">To choose the view it turns to, open the 3D view, pick its marker, move the camera and use “Use this view”.</p>
      </Show>
      <Show when={hotspot().type === 'button'}>
        <label>Action
          <select name="hotspot-action" value={action()?.type ?? 'frame'} onChange={(event) => replace({ ...hotspot(), action: actionOfType(event.currentTarget.value as HotspotAction['type'], action(), scene.currentView()) })}>
            <For each={ACTION_TYPES}>{(type) => <option value={type}>{ACTION_TYPE_LABELS[type]}</option>}</For>
          </select>
        </label>
        <Show when={action()?.type === 'dispatch' ? action() as Extract<HotspotAction, { type: 'dispatch' }> : undefined}>
          {(dispatch) => (
            <label>Event name <small>lowercase letters, digits and hyphens</small>
              <input
                name="hotspot-dispatch"
                value={dispatch().name}
                aria-invalid={api.fields.isInvalid(field('action'))}
                onInput={(event) => {
                  const name = event.currentTarget.value;
                  api.contentApi.editField(
                    field('action'),
                    DISPATCH_NAME.test(name) ? updateHotspot(api.document(), props.sceneId, hotspot().id, { action: { type: 'dispatch', name } }) : null,
                    undefined,
                    'Not saved: start with a letter, then up to 31 lowercase letters, digits or hyphens.',
                  );
                }}
                onChange={(event) => api.fields.revertIfInvalid(field('action'), event.currentTarget, dispatch().name)}
              />
              <FieldError field={field('action')} />
            </label>
          )}
        </Show>
      </Show>
    </div>
  );
}

/** The scene's own keys: a table of bindings, and a row that takes a new key by pressing it. */
function Keybindings(props: SceneSectionProps) {
  const { api } = props;
  const { FieldError } = api.fields;
  const id = () => props.sceneId;
  const field = () => sceneField(id(), 'keys');
  const bindings = () => api.document().scenes[id()]?.keybindings ?? {};
  const [key, setKey] = createSignal<string | null>(null);
  const [note, setNote] = createSignal<string | undefined>();
  const [action, setAction] = createSignal<SceneAction>('toggleAutoRotate');

  function capture(event: KeyboardEvent & { currentTarget: HTMLInputElement }) {
    // Tab still moves focus, so the field can be left from the keyboard; a modifier alone is not a key yet.
    if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) return;
    if (/^(Shift|Control|Alt|Meta)/.test(event.code)) return;
    event.preventDefault();
    event.stopPropagation();
    const check = checkKey({ code: event.code, ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey }, bindings());
    if (!check.ok) {
      setKey(null);
      setNote(undefined);
      api.fields.set({ field: field(), message: check.message });
      return;
    }
    if (api.fields.isInvalid(field())) api.fields.set(null);
    setKey(event.code);
    setNote(check.note);
  }

  function add() {
    const code = key();
    if (code === null) return;
    if (api.commit(setKeybinding(api.document(), id(), code, action()))) {
      setKey(null);
      setNote(undefined);
    }
  }

  return (
    <div class="scene-keys">
      <h3>Keys <small>on top of the arrows, + and -, and Home</small></h3>
      <table class="scene-key-table">
        <thead><tr><th scope="col">Key</th><th scope="col">Does</th><th scope="col"><span class="visually-hidden">Remove</span></th></tr></thead>
        <tbody>
          <For each={Object.entries(bindings())} fallback={<tr><td colSpan={3} class="layout-note">No keys of its own.</td></tr>}>
            {([code, bound]) => (
              <tr>
                <td><kbd>{keyLabel(code)}</kbd></td>
                <td>
                  <select
                    aria-label={`What ${keyLabel(code)} does`}
                    value={bound}
                    onChange={(event) => api.commit(setKeybinding(api.document(), id(), code, event.currentTarget.value as SceneAction))}
                  >
                    <For each={SCENE_ACTIONS}>{(name) => <option value={name}>{ACTION_LABELS[name]}</option>}</For>
                  </select>
                </td>
                <td><button class="button small ghost" aria-label={`Remove the ${keyLabel(code)} key`} onClick={() => api.commit(setKeybinding(api.document(), id(), code, null))}>✕</button></td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <div class="field-grid">
        <label>New key
          <input
            name="scene-key"
            readOnly
            placeholder="Press a key"
            value={key() === null ? '' : keyLabel(key()!)}
            aria-invalid={api.fields.isInvalid(field())}
            aria-describedby="scene-key-help"
            onKeyDown={capture}
          />
        </label>
        <label>Does
          <select name="scene-key-action" value={action()} onChange={(event) => setAction(event.currentTarget.value as SceneAction)}>
            <For each={SCENE_ACTIONS}>{(name) => <option value={name}>{ACTION_LABELS[name]}</option>}</For>
          </select>
        </label>
      </div>
      <small id="scene-key-help" class="layout-note">Focus the field and press the key. Tab, Escape, Enter, Space and keys with Ctrl, Alt or ⌘ are reserved.</small>
      <FieldError field={field()} />
      <Show when={note()}>{(text) => <p class="layout-note">{text()}</p>}</Show>
      <button class="button small" disabled={key() === null} onClick={add}>Add key</button>
    </div>
  );
}
