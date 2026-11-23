/** The publish report: what would be published or why it cannot be, the site address, and the download. */

import { For, Show, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { hasBundlableImages } from './assets.js';
import type { PublishState } from './publish-state';

export function PublishDialog(props: { publish: PublishState; document: Accessor<SiteDocument> }) {
  const state = props.publish;
  return (
    <Show when={state.report()}>
      {(report) => (
        <div class="modal-backdrop" onMouseDown={state.close}>
          <div class="modal" role="dialog" aria-label="Publish report" onMouseDown={(event) => event.stopPropagation()}>
            <div class="modal-heading">
              <h2>{report().ok ? 'Ready to publish' : 'Cannot publish'}</h2>
              <button class="icon-button" aria-label="Close" onClick={state.close}>×</button>
            </div>
            <div class="publish-body">
              <label class="site-url">Site address
                <input
                  name="site-url"
                  type="url"
                  placeholder="https://example.com"
                  value={state.siteUrl()}
                  onChange={(event) => state.changeSiteUrl(event.currentTarget.value)}
                />
                <small>Where the site will live. With it, the download also has a sitemap and an RSS feed of your posts.</small>
              </label>
              <Show when={hasBundlableImages(props.document())}>
                <label class="checkbox">
                  <input type="checkbox" name="bundle-images" checked={state.bundleImages()} onChange={(event) => state.changeBundleImages(event.currentTarget.checked)} />
                  Include images in the site
                </label>
                <small class="publish-note">
                  {state.bundleImages()
                    ? 'The download carries its own copies of the images, fetched from the asset server.'
                    : 'Pages link to the images on the asset server, so it must stay reachable at its address.'}
                </small>
              </Show>
              <Show when={report().errors.length > 0}>
                <ul class="issues errors" data-testid="publish-errors">
                  <For each={report().errors}>{(issue) => <li>{issue.message}</li>}</For>
                </ul>
                <p class="publish-note">Nothing was published. Fix these and try again.</p>
              </Show>
              <Show when={report().ok}>
                <ul class="published-files" data-testid="publish-files">
                  <For each={report().files}>{(file) => <li><code>{file.path}</code></li>}</For>
                  <Show when={report().assets.length > 0}>
                    <li><code>assets/</code> ({report().assets.length} image files)</li>
                  </Show>
                </ul>
              </Show>
              <Show when={state.downloadError()}>{(message) => <p class="import-error" role="alert" data-testid="download-error">{message()}</p>}</Show>
              <Show when={report().warnings.length > 0}>
                <ul class="issues warnings" data-testid="publish-warnings">
                  <For each={report().warnings}>{(issue) => <li>{issue.message}</li>}</For>
                </ul>
              </Show>
            </div>
            <div class="modal-actions">
              <button class="button ghost" onClick={state.close}>Close</button>
              <Show when={report().ok}>
                <button class="button primary" disabled={state.downloading()} onClick={() => void state.downloadSite()}>
                  {state.downloading() ? 'Fetching images…' : 'Download site.zip'}
                </button>
              </Show>
            </div>
          </div>
        </div>
      )}
    </Show>
  );
}
