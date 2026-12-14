/**
 * Buttons that open the image picker (`ImagePicker.tsx`), which loads the first time one is pressed, so its code stays
 * out of the editor's first chunk.
 */

import { Show, createSignal, mergeProps, type Accessor, type JSX } from 'solid-js';
import { getAsset, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import type { AssetState } from './asset-state';
import { describeAsset, thumbnailUrl } from './assets.js';
import type { ImagePickerProps } from './ImagePicker';
import { OnDemandPanel, onDemand } from './on-demand';

const imagePicker = onDemand(() => import('./ImagePicker').then((module) => module.ImagePicker), 'The image picker');

/** A button labelled `label` that opens the picker with `props`; `onOpen` runs as it opens. */
export function ChooseImage(props: Omit<ImagePickerProps, 'onClose'> & { label: string; name: string; onOpen?(): void }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const pickerProps = mergeProps(props, { onClose: () => setOpen(false) });
  return (
    <>
      <button
        type="button"
        class="button small"
        name={props.name}
        onClick={() => {
          props.onOpen?.();
          setOpen(true);
        }}
      >
        {props.label}
      </button>
      <Show when={open()}>
        <OnDemandPanel component={imagePicker} props={pickerProps} what="image picker" />
      </Show>
    </>
  );
}

/** A small thumbnail of the image a setting uses, with its name and size. */
export function CurrentImage(props: { asset: AssetRef }): JSX.Element {
  return (
    <div class="image-current">
      <img src={thumbnailUrl(props.asset)} alt="" />
      <span>{describeAsset(props.asset)}</span>
    </div>
  );
}

/** A setting that is an image (a share image, the site's icon): what it shows, Choose…, and Remove. */
export function ImageField(props: {
  legend: string;
  name: string;
  document: Accessor<SiteDocument>;
  assets: AssetState;
  value: string | undefined;
  /** Said in the picker, e.g. what size an icon should be. */
  note?: string;
  onChange(asset: AssetRef | undefined): void;
}): JSX.Element {
  const asset = () => (props.value === undefined ? undefined : getAsset(props.document(), props.value));
  return (
    <fieldset class="image-field">
      <legend>{props.legend}</legend>
      <Show when={asset()} fallback={<p class="layout-note">{props.value === undefined ? 'None' : 'Missing image'}</p>}>
        {(shown) => <CurrentImage asset={shown()} />}
      </Show>
      <ChooseImage
        label="Choose…"
        name={`${props.name}-choose`}
        title={props.legend}
        action="Use image"
        alt="none"
        document={props.document}
        assets={props.assets}
        current={props.value}
        note={props.note}
        onPick={(choice) => props.onChange(choice.asset)}
      />{' '}
      <Show when={props.value !== undefined}>
        <button type="button" class="button small ghost" name={`${props.name}-remove`} onClick={() => props.onChange(undefined)}>Remove</button>
      </Show>
    </fieldset>
  );
}
