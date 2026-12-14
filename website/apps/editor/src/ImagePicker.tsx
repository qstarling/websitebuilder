/**
 * The image picker: choose an image already in the site, or upload a new one, and give it alt text. It opens from
 * "Insert image…" above a post's text, "Choose image…" beside a cover, and the share image and icon fields of the
 * Site tab and a page's properties. Loaded the first time it opens (`image-picking.tsx`), so none of it is in the
 * editor's first chunk.
 *
 * An upload stays in the picker until "Insert": the caller adds the asset and its use in one commit, so one Undo takes
 * both back, and a cancelled upload leaves nothing in the document.
 */

import { For, Show, createSignal, type Accessor, type JSX } from 'solid-js';
import type { AssetRef, SiteDocument } from '@portfolio-blog/document';
import type { AssetState } from './asset-state';
import { ACCEPTED_IMAGE_TYPES, describeAsset, imageAssets, thumbnailUrl, uploadImage } from './assets.js';
import { uploadFailure } from './upload-failure.js';
import { ModalDialog } from './ModalDialog';
import './image-picker.css';

/** What the picker gives back: the image, and its alt text and whether it is decorative when it asked for them. */
export interface ImageChoice {
  asset: AssetRef;
  alt: string;
  decorative: boolean;
}

export interface ImagePickerProps {
  title: string;
  /** The button that uses the chosen image, e.g. "Insert". */
  action: string;
  document: Accessor<SiteDocument>;
  assets: AssetState;
  /** Which text it asks for: alt text (`body`), alt text or Decorative (`cover`), or none (a share image or icon). */
  alt: 'body' | 'cover' | 'none';
  /** The image chosen now, if any. */
  current?: string | undefined;
  /** The alt text and whether the image is decorative, to start from (a cover's, kept when its image changes). */
  currentAlt?: { alt: string; decorative?: boolean } | undefined;
  /** A note under the images, e.g. what size an icon should be. */
  note?: string;
  onPick(choice: ImageChoice): void;
  onClose(): void;
  /** Where focus goes when it closes, when not back to the button that opened it. */
  returnFocus?: () => HTMLElement | undefined;
}

export function ImagePicker(props: ImagePickerProps): JSX.Element {
  const [uploaded, setUploaded] = createSignal<AssetRef[]>([]);
  const [selected, setSelected] = createSignal(props.current ?? '');
  const [alt, setAlt] = createSignal(props.currentAlt?.alt ?? '');
  const [decorative, setDecorative] = createSignal(props.currentAlt?.decorative === true);
  const [uploading, setUploading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // Uploaded images not in the document yet come after the ones that are, newest last. An upload of an image the site
  // has already (the same id) takes its place: it can come from another server, and its URLs are the ones that work now.
  const images = () => {
    const inSite = imageAssets(props.document()).map((asset) => uploaded().find((other) => other.id === asset.id) ?? asset);
    return [...inSite, ...uploaded().filter((asset) => !inSite.includes(asset))];
  };
  const chosen = () => images().find((asset) => asset.id === selected());

  async function upload(file: File) {
    setError(null);
    setUploading(true);
    let server = props.assets.server().url;
    try {
      const result = await props.assets.uploadVia((target) => {
        server = target.url;
        return uploadImage(target, file, file.name);
      });
      if (!result.ok) {
        setError(uploadFailure(result, server, props.assets.viaAccount()));
        return;
      }
      setUploaded((list) => [...list.filter((asset) => asset.id !== result.asset.id), result.asset]);
      setSelected(result.asset.id);
    } finally {
      setUploading(false);
    }
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const asset = chosen();
    if (!asset) return;
    props.onPick({ asset, alt: decorative() ? '' : alt().trim(), decorative: decorative() });
    props.onClose();
  }

  return (
    <ModalDialog title={props.title} onClose={props.onClose} class="image-picker" returnFocus={props.returnFocus}>
      <form onSubmit={submit}>
        <fieldset class="image-choices">
          <legend>Images in this site</legend>
          <For each={images()} fallback={<p class="layout-note">No images yet: upload one.</p>}>
            {(asset) => (
              <label class="image-choice">
                <input type="radio" name="image-choice" value={asset.id} checked={selected() === asset.id} onChange={() => setSelected(asset.id)} />
                <img src={thumbnailUrl(asset)} alt="" />
                <span>{describeAsset(asset)}</span>
              </label>
            )}
          </For>
        </fieldset>
        <Show when={props.note}>{(note) => <p class="layout-note">{note()}</p>}</Show>
        <label class="button small upload-button" classList={{ disabled: uploading() }}>
          {uploading() ? 'Optimizing…' : 'Upload a new image'}
          <input
            type="file"
            name="image-file"
            accept={ACCEPTED_IMAGE_TYPES}
            // Not `disabled`: that would drop focus from it to the page while the image uploads.
            aria-disabled={uploading()}
            onClick={(event) => { if (uploading()) event.preventDefault(); }}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void upload(file);
            }}
          />
        </label>
        <Show when={error()}>{(message) => <p class="field-error" role="alert">{message()}</p>}</Show>
        <Show when={props.alt !== 'none'}>
          <label>Alt text
            <input
              name="image-alt"
              value={alt()}
              required={!decorative()}
              disabled={decorative()}
              placeholder="What the image shows"
              onInput={(event) => setAlt(event.currentTarget.value)}
            />
          </label>
          <Show when={props.alt === 'cover'}>
            <label class="checkbox">
              <input type="checkbox" name="image-decorative" checked={decorative()} onChange={(event) => setDecorative(event.currentTarget.checked)} />
              Decorative image (screen readers skip it)
            </label>
          </Show>
        </Show>
        <div class="modal-actions">
          <button type="button" class="button ghost" onClick={() => props.onClose()}>Cancel</button>
          <button type="submit" class="button primary" disabled={!chosen() || uploading()}>{props.action}</button>
        </div>
      </form>
    </ModalDialog>
  );
}
