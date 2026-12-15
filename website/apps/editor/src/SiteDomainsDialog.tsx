/**
 * A site's custom domains (platform.tsx loads it on demand): each with its state in words, the TXT record that proves
 * it is the owner's, and what to point it at; owners add, check and remove them. Results are read out in the dialog's
 * one status region, as the rest of the editor is inert while it is open.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { describeError, type ApiClient } from './api/client';
import { addDomain, listDomains, removeDomain, verifyDomain, type DomainView } from './api/site-domains';
import type { AccountSite } from './account-hosting';
import { DeleteButton, FormError, createRunner } from './account-ui';
import { ModalDialog } from './ModalDialog';
import { cleanDomainInput, neighbourAfter, pointingText, statusText, wwwSuggestion } from './site-domains-state';

/**
 * Copies `text`, or, where the clipboard cannot be written (not offered, or refused), selects `shown` so it can be
 * copied by hand; whether it was copied.
 */
async function copyOrSelect(text: string, shown: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    getSelection()?.selectAllChildren(shown);
    return false;
  }
}

/** One part of a TXT record, with a button that copies it. */
function RecordValue(props: { term: string; value: string; domain: string; class: string; announce(message: string): void }): JSX.Element {
  let shown!: HTMLElement;
  const what = () => `${props.term.toLowerCase()} of the TXT record for ${props.domain}`;
  const copy = async () => {
    props.announce('');
    props.announce(await copyOrSelect(props.value, shown)
      ? `Copied the ${what()}.`
      : `Selected the ${what()}: press Ctrl+C, or ⌘C on a Mac, to copy it.`);
  };
  return (
    <>
      <dt>{props.term}</dt>
      <dd>
        <code ref={shown}>{props.value}</code>
        <button type="button" class={`button small ghost ${props.class}`} aria-label={`Copy ${what()}`} onClick={() => void copy()}>Copy</button>
      </dd>
    </>
  );
}

function DomainRow(props: {
  view: DomainView;
  owner: boolean;
  check(): Promise<void>;
  remove(): void;
  announce(message: string): void;
}): JSX.Element {
  const [confirming, setConfirming] = createSignal(false);
  const [checking, setChecking] = createSignal(false);
  const check = () => {
    if (checking()) return;
    setChecking(true);
    void props.check().finally(() => setChecking(false));
  };
  const view = () => props.view;
  const needsRecord = () => view().status !== 'verified' || view().failingSince !== null;
  return (
    <li class="domain-row" data-domain={view().domain}>
      <p class="domain-name">
        <strong>{view().displayDomain}</strong>
        <Show when={view().displayDomain !== view().domain}> <small>({view().domain})</small></Show>
        <Show when={view().primary}> <small>· primary</small></Show>
      </p>
      <p class="account-note">{statusText(view())}</p>
      <Show when={needsRecord()}>
        <dl class="domain-record">
          <dt>Type</dt>
          <dd>TXT</dd>
          <RecordValue term="Name" value={view().txt.name} domain={view().domain} class="copy-name" announce={props.announce} />
          <RecordValue term="Value" value={view().txt.value} domain={view().domain} class="copy-value" announce={props.announce} />
        </dl>
      </Show>
      <Show when={pointingText(view())}>{(text) => <p class="account-note">{text()}</p>}</Show>
      <Show when={props.owner}>
        <span class="account-row-buttons">
          {/* Not disabled while it runs, which would drop the focus: a second press is ignored instead. */}
          <button
            type="button"
            class="button small domain-check"
            aria-busy={checking()}
            aria-label={`Check now: ${view().domain}`}
            onClick={check}
          >{checking() ? 'Checking…' : 'Check now'}</button>
          <DeleteButton
            name={view().domain}
            confirming={confirming()}
            disabled={false}
            onClick={() => (confirming() ? (setConfirming(false), props.remove()) : setConfirming(true))}
          />
        </span>
      </Show>
    </li>
  );
}

export default function SiteDomainsDialog(props: {
  api: ApiClient;
  site: AccountSite;
  onClose(): void;
  /** Where focus goes as it closes, when what opened it has gone. */
  returnFocus?: () => HTMLElement | undefined;
}): JSX.Element {
  const api = props.api;
  const site = props.site.name;
  const owner = props.site.role === 'owner';
  const [domains, setDomains] = createSignal<DomainView[] | null>(null);
  const [status, setStatus] = createSignal('');
  const [typed, setTyped] = createSignal('');
  /** The list's errors (reading, checking, removing), and the add form's apart, beside its field. */
  const rows = createRunner();
  const adding = createRunner();
  let list!: HTMLUListElement;
  let input: HTMLInputElement | undefined;

  void listDomains(api, site).then(setDomains, (cause: unknown) => rows.setError(describeError(cause)));
  /** Whether `domain` is still listed: what a request answers after it was removed is dropped. */
  const listed = (domain: string) => domains()?.some((view) => view.domain === domain) ?? false;

  const focusIn = (domain: string, control: string) =>
    list.querySelector<HTMLElement>(`[data-domain="${CSS.escape(domain)}"] ${control}`)?.focus();
  const replace = (next: DomainView) => setDomains((all) => all!.map((view) => (view.domain === next.domain ? next : view)));

  function add(event: SubmitEvent) {
    event.preventDefault();
    if (adding.busy()) return;
    const form = event.currentTarget as HTMLFormElement;
    const name = cleanDomainInput(typed());
    const www = new FormData(form).get('add-www') === 'on' ? wwwSuggestion(name) : null;
    const names = www ? [name, www] : [name];
    const added: string[] = [];
    setStatus('');
    void adding.run(async () => {
      for (const each of names) {
        const view = await addDomain(api, site, each);
        added.push(view.domain);
        setDomains((all) => [...all!, view]);
      }
    }).then((ok) => {
      if (added.length === 0) return;
      if (ok) {
        form.reset();
        setTyped('');
      }
      setStatus(`Added ${added.join(' and ')}. Add the TXT record shown for each, then check it.`);
      focusIn(added[0]!, '.copy-value');
    });
  }

  async function check(domain: string) {
    setStatus('');
    await rows.run(async () => {
      const view = await verifyDomain(api, site, domain).catch((cause: unknown) => {
        if (listed(domain)) throw cause;
      });
      if (!view || !listed(domain)) return;
      replace(view);
      setStatus(`${domain}: ${statusText(view)}`);
    });
  }

  async function remove(domain: string) {
    setStatus('');
    const next = neighbourAfter(domains()!, domain);
    const ok = await rows.run(async () => {
      await removeDomain(api, site, domain);
      setDomains((all) => all!.filter((view) => view.domain !== domain));
    });
    if (!ok) return;
    setStatus(`Removed ${domain}. It is no longer served within a minute.`);
    if (next) focusIn(next, '.domain-check');
    else input?.focus();
  }

  return (
    <ModalDialog title={`Domains of ${site}`} onClose={() => props.onClose()} class="domains-dialog" returnFocus={props.returnFocus}>
      <p class="account-note">
        Serve this site at a domain of your own. Prove it is yours with a TXT record, and point it at this host. It can take
        up to an hour for DNS changes to be seen; once verified, the site is served there within a minute and HTTPS is set
        up on the first visit.
      </p>
      <Show when={!owner}><p class="account-note">Only the site's owners can change its domains.</p></Show>
      <p class="account-note" role="status">{status()}</p>
      <FormError error={rows.error()} />
      <Show when={domains()} fallback={<Show when={!rows.error()}><p class="account-note">Reading the domains…</p></Show>}>
        {(all) => (
          <>
            <ul class="account-list" aria-label="Domains" ref={list}>
              <For each={all()} fallback={<li class="account-note">No domains yet.</li>}>
                {(view) => (
                  <DomainRow view={view} owner={owner} check={() => check(view.domain)} remove={() => void remove(view.domain)} announce={setStatus} />
                )}
              </For>
            </ul>
            <Show when={owner}>
              <form class="account-form" onSubmit={add}>
                <label>Domain
                  <input
                    ref={input}
                    name="domain"
                    required
                    autocomplete="off"
                    placeholder="www.example.org"
                    aria-describedby={adding.error() ? 'domain-hint domain-error' : 'domain-hint'}
                    aria-invalid={adding.error() !== null}
                    onInput={(event) => setTyped(event.currentTarget.value)}
                  />
                </label>
                <small id="domain-hint">A name you own, such as www.example.org. A pasted address works too.</small>
                <Show when={wwwSuggestion(typed())}>
                  {(www) => <label class="checkbox"><input type="checkbox" name="add-www" />Also add {www()}</label>}
                </Show>
                <FormError error={adding.error()} id="domain-error" />
                <div class="modal-actions">
                  <button type="submit" class="button small primary">{adding.busy() ? 'Adding…' : 'Add domain'}</button>
                </div>
              </form>
            </Show>
          </>
        )}
      </Show>
    </ModalDialog>
  );
}
