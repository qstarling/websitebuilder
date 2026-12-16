/** The account dialog's sites: each with the account's role in it, its members and its domains, and a form that makes a new one. */

import { For, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import { SITE_NAME_RULE, type AccountSite } from './account-hosting';
import { FormError, createRunner, readForm } from './account-ui';
import { createSite, listSites } from './api-tokens';
import type { PlatformContext } from './platform';

export function SitesSection(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const runner = createRunner();
  const [sites, setSites] = createSignal<AccountSite[]>([]);
  /** What the section says, in its own status region: the notices are inert behind the modal account dialog. */
  const [status, setStatus] = createSignal('');
  let list!: HTMLUListElement;
  let nameInput!: HTMLInputElement;
  const refetch = () => listSites(platform.api).then(setSites, (cause: unknown) => runner.setError(describeError(cause)));
  const back = platform.takeSitesReturn();
  // Back on the button that opened the site's dialog; a site the person has left has none, so the form takes it.
  void refetch().then(() => {
    if (!back) return;
    (list.querySelector<HTMLElement>(`[data-site-${back.kind}="${CSS.escape(back.name)}"]`) ?? nameInput).focus();
    setStatus(back.message ?? '');
  });

  function create(event: SubmitEvent) {
    const form = event.currentTarget as HTMLFormElement;
    const name = readForm(event)('site-name');
    if (runner.busy()) return;
    void runner.run(async () => {
      await createSite(platform.api, name);
      form.reset();
      await refetch();
    }).then((ok) => setStatus(ok ? `Site ${name} created.` : ''));
  }

  return (
    <section aria-labelledby="sites-heading">
      <h3 id="sites-heading">Sites</h3>
      <p class="account-note" role="status">{status()}</p>
      <FormError error={runner.error()} />
      <ul class="account-list" ref={list}>
        <For each={sites()} fallback={<li class="account-note">No sites yet.</li>}>
          {(site) => (
            <li class="account-row">
              <span><strong>{site.name}</strong><small> · {site.role === 'owner' ? 'owner' : 'editor: previews only'}</small></span>
              <span class="account-row-buttons">
                <button
                  class="button small ghost"
                  data-site-members={site.name}
                  aria-label={`Members… of ${site.name}`}
                  onClick={() => platform.setDialog({ siteMembers: site, back: 'account' })}
                >Members…</button>
                <button
                  class="button small ghost"
                  data-site-domains={site.name}
                  aria-label={`Domains… of ${site.name}`}
                  onClick={() => platform.setDialog({ siteDomains: site, back: 'account' })}
                >Domains…</button>
              </span>
            </li>
          )}
        </For>
      </ul>
      <form class="account-inline-form" onSubmit={create}>
        <label>New site name<input ref={nameInput} name="site-name" required maxLength={49} aria-describedby="sites-name-rule" /></label>
        <button type="submit" class="button small">Create site</button>
      </form>
      <small id="sites-name-rule" class="account-note">{SITE_NAME_RULE} It is part of the site's address.</small>
    </section>
  );
}
