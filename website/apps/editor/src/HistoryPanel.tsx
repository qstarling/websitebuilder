/**
 * The open configuration's history in the account, newest first, a page at a time. Any revision can be restored
 * (a new revision with its document, so a restore is undone by restoring the one before it), opened as a separate
 * copy on this device, or made the start of a new configuration, unless retention has pruned its document: an old
 * autosave's entry stays, marked Pruned, with nothing to open.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { isApiError } from './api/client';
import type { Revision, RevisionKind } from './api/remote-projects';
import { FormError, createRunner, readForm } from './account-ui';
import { ModalDialog } from './ModalDialog';
import type { PlatformContext } from './platform';
import type { RemoteLink } from './projects';

const KIND_LABELS: Record<RevisionKind, string> = {
  autosave: 'Saved',
  checkpoint: 'Checkpoint',
  import: 'Uploaded',
  restore: 'Restored',
};

export const PRUNED_MESSAGE = 'That version’s document was pruned to save space: only its entry in the history is kept.';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function HistoryPanel(props: { platform: PlatformContext; link: RemoteLink; onClose(): void }): JSX.Element {
  const platform = props.platform;
  const [revisions, setRevisions] = createSignal<Revision[]>([]);
  const [cursor, setCursor] = createSignal<string | undefined>();
  const { busy, error, run } = createRunner();
  /** The revision a new configuration is being named for. */
  const [branching, setBranching] = createSignal<string | null>(null);

  /** Reads the newest page again, or (`more`) the page after the last one shown. */
  async function fetchPage(more = false) {
    const page = await platform.remote.listRevisions(props.link.projectId, { configuration: props.link.configuration, cursor: more ? cursor() : undefined });
    setRevisions(more ? [...revisions(), ...page.items] : page.items);
    setCursor(page.nextCursor);
  }
  const load = (more = false) => run(() => fetchPage(more));
  void load();

  /** Runs an action on a revision; one pruned since the list was read is shown pruned, and the reason said. */
  const act = (task: () => Promise<void>) => run(async () => {
    try {
      await task();
    } catch (cause) {
      if (!isApiError(cause, 'revision-pruned')) throw cause;
      await fetchPage();
      throw new Error(PRUNED_MESSAGE);
    }
  });

  const restore = (revision: Revision) => act(async () => {
    await platform.sync()!.restore(revision.id);
    platform.announce(`Restored the version from ${when(revision.createdAt)}. To undo it, restore the revision before this one.`);
    await load();
  });

  const openCopy = (revision: Revision) => act(async () => {
    const { doc } = await platform.remote.getRevisionDocument(props.link.projectId, revision.id);
    platform.flushSave();
    const meta = platform.store.create(`${platform.project().name} (${when(revision.createdAt)})`, doc);
    platform.openInEditor(meta, doc);
    props.onClose();
    platform.announce(`Opened the version from ${when(revision.createdAt)} as a separate project on this device.`);
  });

  function branch(revision: Revision, event: SubmitEvent) {
    const name = readForm(event)('name');
    void act(async () => {
      await platform.remote.createConfiguration(props.link.projectId, name, revision.id);
      await platform.sync()!.switchConfiguration(name);
      props.onClose();
      platform.announce(`Made the ${name} configuration from the version of ${when(revision.createdAt)}, and switched to it.`);
    });
  }

  const author = (revision: Revision) => (revision.authorId === platform.account.user()?.id ? 'you' : 'another member');

  return (
    <ModalDialog title={`History of ${props.link.configuration}`} onClose={props.onClose} class="history-dialog">
      <FormError error={error()} />
      <ul class="account-list history-list" aria-busy={busy()}>
        <For each={revisions()}>
          {(revision) => {
            const latest = () => revision.id === props.link.head;
            return (
              <li class="account-row" classList={{ current: latest() }}>
                <span>
                  <strong>{KIND_LABELS[revision.kind]}</strong>
                  <small> · {when(revision.createdAt)} · by {author(revision)}{latest() ? ' · open now' : ''}</small>
                </span>
                <Show when={!revision.pruned} fallback={<small class="history-pruned" title={PRUNED_MESSAGE}>Pruned</small>}>
                  <Show when={branching() === revision.id} fallback={
                    <span class="account-row-buttons">
                      <Show when={!latest()}>
                        <button class="button small" aria-label={`Restore the version from ${when(revision.createdAt)}`} disabled={busy()} onClick={() => void restore(revision)}>Restore</button>
                      </Show>
                      <button class="button small ghost" aria-label={`Open as a copy: the version from ${when(revision.createdAt)}`} disabled={busy()} onClick={() => void openCopy(revision)}>Open as a copy</button>
                      <button class="button small ghost" aria-label={`New configuration from here: the version from ${when(revision.createdAt)}`} disabled={busy()} onClick={() => setBranching(revision.id)}>New configuration from here</button>
                    </span>
                  }>
                    <form class="account-inline-form" onSubmit={(event) => branch(revision, event)}>
                      <input name="name" aria-label="New configuration’s name" required pattern="[a-z0-9][a-z0-9\-]{0,39}" placeholder="dark-theme" />
                      <button type="submit" class="button small primary" disabled={busy()}>Create</button>
                      <button type="button" class="button small ghost" onClick={() => setBranching(null)}>Cancel</button>
                    </form>
                  </Show>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <Show when={cursor()}>
        <button class="button small" disabled={busy()} onClick={() => void load(true)}>Show older revisions</button>
      </Show>
    </ModalDialog>
  );
}
