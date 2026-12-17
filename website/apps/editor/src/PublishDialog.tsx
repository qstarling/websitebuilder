/** The publish report: what would be published or why it cannot be, the site address, the download, and deploying to a host. */

import { For, Show, createSignal, untrack, type Accessor, type JSX } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import { isSiteName, normalizeHostUrl } from '@portfolio-blog/publisher';
import { hasBundlableAssets } from './assets.js';
import { SITE_NAME_RULE } from './account-hosting';
import { groupAltWarnings, type PublishState } from './publish-state';

/** Scrolls a message that just appeared into view, since the dialog's body scrolls. */
const revealSoon = (element: HTMLElement) => queueMicrotask(() => element.scrollIntoView?.({ block: 'nearest' }));

/** The host's address and its own token, for deploys without an account. */
function LegacyHost(props: { state: PublishState }): JSX.Element {
  const state = props.state;
  return (
    <>
      <label>Site name
        <input
          name="site-name"
          value={state.siteName()}
          aria-invalid={!isSiteName(state.siteName())}
          onChange={(event) => state.changeSiteName(event.currentTarget.value)}
        />
      </label>
      <label>Host address
        <input
          name="host-url"
          type="url"
          value={state.host().url}
          aria-invalid={normalizeHostUrl(state.host().url) === null}
          onChange={(event) => state.changeHost({ url: event.currentTarget.value.trim() })}
        />
      </label>
      <label>Deploy token
        <input
          name="host-token"
          type="password"
          autocomplete="off"
          value={state.host().token}
          placeholder="Only if the host has one"
          onChange={(event) => state.changeHost({ token: event.currentTarget.value.trim() })}
        />
      </label>
      <small>
        Run it with <code>pb-host serve</code> (in <code>website/apps/host</code>). Every deploy gets a preview address of its own;
        "Deploy live" also makes it the site.
      </small>
    </>
  );
}

/** Creates a site in the account, starting from `initial`; the new site is then the one deploys go to. */
function NewSiteForm(props: { state: PublishState; initial: string; onCreated: () => void }): JSX.Element {
  const state = props.state;
  const [name, setName] = createSignal(untrack(() => props.initial));
  /** Whether submitting was refused for an empty name. */
  const [refused, setRefused] = createSignal(false);
  return (
    <form
      class="new-site"
      onSubmit={(event) => {
        event.preventDefault();
        void state.createSite(name().trim()).then((created) => created && props.onCreated());
      }}
    >
      <label>New site name
        <input
          name="new-site"
          value={name()}
          aria-describedby="new-site-hint"
          required
          aria-invalid={(name() !== '' || refused()) && !isSiteName(name().trim())}
          onInvalid={() => setRefused(true)}
          onInput={(event) => setName(event.currentTarget.value)}
        />
      </label>
      <small id="new-site-hint">{SITE_NAME_RULE} It is part of the site's address.</small>
      <Show when={state.siteError()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
      <button class="button ghost" type="submit" disabled={state.creatingSite()}>{state.creatingSite() ? 'Creating…' : 'Create site'}</button>
    </form>
  );
}

export function PublishDialog(props: { publish: PublishState; document: Accessor<SiteDocument> }) {
  const state = props.publish;
  const warnings = () => groupAltWarnings(props.document(), state.report()?.warnings ?? []);
  let siteSelect: HTMLSelectElement | undefined;
  /** After a site is made, focus goes to the select naming it: the form that had it may be gone. */
  const focusSite = () => siteSelect?.focus();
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
              <Show when={hasBundlableAssets(props.document())}>
                <label class="checkbox">
                  <input type="checkbox" name="bundle-images" checked={state.bundleImages()} onChange={(event) => state.changeBundleImages(event.currentTarget.checked)} />
                  Include images and models in the site
                </label>
                <small class="publish-note">
                  {state.bundleImages()
                    ? 'The download carries its own copies of the images and models, fetched from the asset server.'
                    : 'Pages link to the images and models on the asset server, so it must stay reachable at its address. '
                      + 'It may delete files that no kept version of any project has used for a month, so a site hosted elsewhere keeps its images and models only while a project still uses them.'}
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
                    <li><code>assets/</code> ({report().assets.length} files from the asset server)</li>
                  </Show>
                </ul>
              </Show>
              <Show when={state.deployStatus()}>{(status) => <p class="publish-note" role="status">{status()}</p>}</Show>
              <Show when={state.deployError()}>{(message) => <p class="import-error" role="alert" data-testid="deploy-error" ref={revealSoon}>{message()}</p>}</Show>
              <Show when={state.lastDeploy()}>
                {(last) => (
                  <p class="deploy-result" data-testid="deploy-result" ref={revealSoon}>
                    <Show
                      when={last().deploy.production}
                      fallback={<>Preview ready: <a href={last().deploy.previewUrl} target="_blank" rel="noopener noreferrer">{last().deploy.previewUrl}</a></>}
                    >
                      Live at <a href={last().productionUrl} target="_blank" rel="noopener noreferrer">{last().productionUrl}</a>
                      {' '}(this deploy: <a href={last().deploy.previewUrl} target="_blank" rel="noopener noreferrer">{last().deploy.id}</a>)
                    </Show>
                    <Show when={!last().deploy.production}>
                      {' '}<button class="button ghost" disabled={state.deploying() !== null} onClick={() => void state.promote()}>
                        {state.deploying() === 'promote' ? 'Making it live…' : 'Make it live'}
                      </button>
                    </Show>
                  </p>
                )}
              </Show>
              <Show when={report().ok}>
                <details class="hosting" open={untrack(() => state.lastDeploy() !== null)}>
                  <summary>Host</summary>
                  <Show when={state.viaAccount()} fallback={<LegacyHost state={state} />}>
                  <Show when={state.sites()} fallback={<p class="publish-note">Reading your account's sites…</p>}>
                    {(sites) => (
                      <Show
                        when={sites().length > 0}
                        fallback={
                          <>
                            <p class="publish-note">Your account has no sites yet. Create one to deploy to.</p>
                            <NewSiteForm state={state} initial={untrack(state.siteName)} onCreated={focusSite} />
                          </>
                        }
                      >
                        <label>Site
                          <select ref={siteSelect} name="site-name" value={state.siteName()} onChange={(event) => state.changeSiteName(event.currentTarget.value)}>
                            <For each={sites()}>{(site) => <option value={site.name}>{site.name}{site.role === 'owner' ? '' : ' (editor: previews only)'}</option>}</For>
                          </select>
                        </label>
                        <Show when={state.ownsSite()}>
                          <button type="button" class="button ghost" aria-label={`Domains… of ${state.siteName()}`} onClick={state.openDomains}>Domains…</button>
                        </Show>
                        <small>Deploys use short-lived tokens from your account. Every deploy gets a preview address of its own; "Deploy live" also makes it the site.</small>
                        <details class="new-site-disclosure">
                          <summary>New site…</summary>
                          <NewSiteForm state={state} initial="" onCreated={focusSite} />
                        </details>
                      </Show>
                    )}
                  </Show>
                  </Show>
                </details>
              </Show>
              <Show when={state.downloadError()}>{(message) => <p class="import-error" role="alert" data-testid="download-error">{message()}</p>}</Show>
              <Show when={warnings().others.length > 0}>
                <ul class="issues warnings" data-testid="publish-warnings">
                  <For each={warnings().others}>{(issue) => <li>{issue.message}</li>}</For>
                </ul>
              </Show>
              <Show when={warnings().missingAlt > 0}>
                <details class="issues warnings alt-warnings" data-testid="publish-alt-warnings">
                  <summary>{warnings().missingAlt === 1 ? '1 image has' : `${warnings().missingAlt} images have`} no alt text</summary>
                  <p class="publish-note">Screen readers have nothing to say for them. Describe each one, or mark it decorative, in:</p>
                  <ul>
                    <For each={warnings().places}>{(place) => <li>{place}</li>}</For>
                  </ul>
                </details>
              </Show>
            </div>
            <div class="modal-actions">
              <button class="button ghost" onClick={state.close}>Close</button>
              <Show when={report().ok}>
                <button class="button ghost" disabled={state.deploying() !== null} onClick={() => void state.deploy(false)}>
                  {state.deploying() === 'preview' ? 'Deploying…' : 'Deploy preview'}
                </button>
                <button class="button ghost" disabled={state.deploying() !== null} onClick={() => void state.deploy(true)}>
                  {state.deploying() === 'production' ? 'Deploying…' : 'Deploy live'}
                </button>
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
