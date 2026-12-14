/**
 * The Image section of the Properties panel: the current image, whether it is decorative (with a note when it has no
 * alt text and is not), uploads, earlier uploads and the asset server.
 */

import { For, Show, type Accessor } from 'solid-js';
import type { Node, SiteDocument } from '@portfolio-blog/document';
import { ACCEPTED_IMAGE_TYPES, describeAsset, imageAssets, normalizeServerUrl, thumbnailUrl } from './assets.js';
import type { AssetState } from './asset-state';

export function AssetPanel(props: {
  assets: AssetState;
  node: Node;
  document: Accessor<SiteDocument>;
  setDecorative(decorative: boolean): void;
}) {
  const state = props.assets;
  const shown = () => {
    const id = props.node.properties?.assetId;
    return typeof id === 'string' ? props.document().assets[id] : undefined;
  };
  const others = () => imageAssets(props.document()).filter((asset) => asset.id !== shown()?.id);
  const decorative = () => props.node.properties?.decorative === true;
  const altMissing = () => !decorative() && String(props.node.properties?.alt ?? '').trim() === '';
  return (
    <div class="property-section image-section">
      <h3>Image</h3>
      <Show when={shown()} fallback={<p class="layout-note">Upload an image: the asset pipeline makes AVIF, WebP and JPEG copies at several widths, and the site loads the smallest one that is sharp.</p>}>
        {(asset) => (
          <div class="image-current">
            <img src={thumbnailUrl(asset())} alt="" />
            <span data-testid="image-asset">{describeAsset(asset())}</span>
          </div>
        )}
      </Show>
      <label class="button small upload-button" classList={{ disabled: state.uploading() }}>
        {state.uploading() ? 'Optimizing…' : shown() ? 'Replace image…' : 'Upload image…'}
        <input
          type="file"
          name="image-file"
          accept={ACCEPTED_IMAGE_TYPES}
          disabled={state.uploading()}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void state.uploadToSelected(file);
          }}
        />
      </label>{' '}
      <Show when={shown()}>
        <button class="button small ghost" onClick={state.removeImage}>Remove image</button>
      </Show>
      <Show when={state.uploadError()}>{(message) => <p class="field-error" role="alert">{message()}</p>}</Show>
      <label class="checkbox">
        <input type="checkbox" name="decorative" checked={decorative()} onChange={(event) => props.setDecorative(event.currentTarget.checked)} />
        Decorative image (screen readers skip it)
      </label>
      <Show when={altMissing()}>
        <p class="layout-note" role="note">This image has no alt text: describe it under Content (alt), or mark it decorative.</p>
      </Show>
      <Show when={others().length > 0}>
        <label>Use an uploaded image
          <select name="asset" value="" onChange={(event) => { if (event.currentTarget.value) state.useAsset(event.currentTarget.value); }}>
            <option value="">Choose…</option>
            <For each={others()}>
              {(asset) => <option value={asset.id}>{describeAsset(asset)}</option>}
            </For>
          </select>
        </label>
      </Show>
      <Show when={!state.viaAccount()} fallback={<small class="asset-server">Uploads go to your account's asset server.</small>}>
      <details class="asset-server">
        <summary>Asset server</summary>
        <label>Address
          <input
            name="asset-server-url"
            type="url"
            value={state.server().url}
            aria-invalid={normalizeServerUrl(state.server().url) === null}
            onChange={(event) => state.changeServer({ url: event.currentTarget.value.trim() })}
          />
        </label>
        <label>Upload token
          <input
            name="asset-server-token"
            type="password"
            autocomplete="off"
            value={state.server().token}
            placeholder="Only if the server has one"
            onChange={(event) => state.changeServer({ token: event.currentTarget.value.trim() })}
          />
        </label>
        <small>Run it with <code>pb-assets serve</code> (in <code>website/services/asset-pipeline</code>).</small>
      </details>
      </Show>
    </div>
  );
}
