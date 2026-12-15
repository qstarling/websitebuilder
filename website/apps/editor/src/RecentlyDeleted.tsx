/**
 * The Projects dialog's Recently deleted section: the projects deleted on this device in the last 30 days, each with
 * Restore. The list is read when the section opens, and again whenever the projects change while it is open.
 * `account` is the account's deleted projects, which the account side lists, also once the section opens.
 */

import { For, Show, createComponent, createEffect, createSignal, on, type JSX } from 'solid-js';
import type { DeletedProject, LocalSafety } from './local-safety';
import { describeAge } from './projects';
import type { ProjectsMenu } from './projects-menu';

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });

export default function RecentlyDeleted(props: { safety: LocalSafety; menu: ProjectsMenu; account?: () => JSX.Element }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  /** The entries, null until read, or `failed` when they could not be. */
  const [entries, setEntries] = createSignal<DeletedProject[] | 'failed' | null>(null);
  createEffect(on([open, props.menu.projects], ([shown]) => {
    if (shown) props.safety.deleted().then(setEntries, () => setEntries('failed'));
  }));

  return (
    <details class="recently-deleted" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Recently deleted</summary>
      <Show when={entries()} keyed fallback={<p class="layout-note">Loading…</p>}>
        {(list) => list === 'failed'
          ? <p class="import-error" role="alert">Recently deleted could not be read. Reload the page to try again.</p>
          : (
            <Show when={list.length > 0} fallback={<p class="layout-note">Nothing was deleted on this device in the last 30 days.</p>}>
              <ul class="project-list" aria-label="Recently deleted projects">
                <For each={list}>
                  {(entry) => (
                    <li class="deleted-row">
                      <div class="project-info">
                        <strong>{entry.meta.name}</strong>
                        <small>Deleted {describeAge(entry.deletedAt)} · removed for good on {day(entry.purgeAt)}</small>
                      </div>
                      <div class="project-buttons">
                        <button class="button small" aria-label={`Restore ${entry.meta.name}`} onClick={() => void props.menu.restoreFromTrash(entry.meta.id)}>Restore</button>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
      </Show>
      <Show when={open() && props.account}>{(section) => createComponent(section(), {})}</Show>
    </details>
  );
}
