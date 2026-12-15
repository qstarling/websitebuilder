/**
 * What the Projects dialog shows once signed in: a badge on each local project ("On this device", "Synced", "Not
 * synced") with Upload for one in no account, and the projects that are in the account only, which Open downloads
 * to this device. Their owner can delete them from the account, after a second press, and restore them from
 * Recently deleted. The local list itself stays `ProjectsMenu.tsx`'s.
 */

import { For, Show, createSignal, createUniqueId, type JSX } from 'solid-js';
import { describeError } from './api/client';
import type { DeletedProject } from './api/remote-projects';
import { DeleteButton, FormError, createRunner } from './account-ui';
import type { PlatformContext } from './platform';
import type { ProjectMeta } from './projects';
import { BADGE_LABELS, accountOnly, badgeOf, restoredMessage, trashNote } from './remote-list';

/**
 * "Delete from account", for a project the account owns: a second press moves it to the account's Recently deleted.
 * An open copy that is linked to it is checked again, so it says at once that it is no longer synced.
 */
function DeleteFromAccount(props: { platform: PlatformContext; projectId: string; name: string }): JSX.Element {
  const platform = props.platform;
  const [confirming, setConfirming] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const note = createUniqueId();

  async function remove() {
    setBusy(true);
    try {
      await platform.remote.deleteProject(props.projectId);
      platform.announce(`Deleted ${props.name} from your account. Restore it from Recently deleted.`);
      if (platform.sync()?.linked()?.projectId === props.projectId) platform.sync()!.opened();
      await platform.refreshAccountProjects();
    } catch (error) {
      platform.announce(`${props.name} could not be deleted from your account: ${describeError(error)}`, 'error');
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <>
      <DeleteButton
        name={props.name}
        verb="Delete from account"
        confirmVerb="Yes, delete from account"
        confirming={confirming()}
        disabled={busy()}
        describedBy={confirming() ? note : undefined}
        onClick={() => (confirming() ? void remove() : setConfirming(true))}
      />
      <Show when={confirming()}>
        <small id={note}>It goes to Recently deleted, and still counts toward your storage until it is removed for good.</small>
      </Show>
    </>
  );
}

export function ProjectBadge(props: { platform: PlatformContext; meta: ProjectMeta }): JSX.Element {
  const platform = props.platform;
  const [busy, setBusy] = createSignal(false);
  const badge = () => {
    const user = platform.account.user();
    return user ? badgeOf(props.meta, user.id) : null;
  };
  /** The account's project this one is linked to, when the account owns it. */
  const owned = () => platform.accountProjects().find((project) => project.owner && project.id === props.meta.remote?.projectId);

  async function upload() {
    setBusy(true);
    try {
      await platform.sync()!.upload(props.meta.id);
      platform.announce(`Uploaded ${props.meta.name} to your account.`);
    } catch (error) {
      platform.announce(`${props.meta.name} could not be uploaded: ${describeError(error)}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={badge()}>
      {(kind) => (
        <>
          <span class={`sync-badge ${kind()}`}>{BADGE_LABELS[kind()]}</span>
          <Show when={kind() === 'device'}>
            <button class="button small ghost" aria-label={`Upload ${props.meta.name} to your account`} disabled={busy()} onClick={() => void upload()}>Upload</button>
          </Show>
          <Show when={owned()}>
            {(project) => <DeleteFromAccount platform={platform} projectId={project().id} name={props.meta.name} />}
          </Show>
        </>
      )}
    </Show>
  );
}

export function RemoteProjectsSection(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const { busy, error, run } = createRunner();
  void run(platform.refreshAccountProjects);

  const only = () => {
    const user = platform.account.user();
    // Read again as links change (an upload, or opening one of these).
    platform.link();
    return user ? accountOnly(platform.store.list(), platform.accountProjects(), user.id) : [];
  };

  return (
    <section class="remote-projects" aria-labelledby="remote-projects-heading">
      <FormError error={error()} />
      <Show when={only().length > 0}>
        <h3 id="remote-projects-heading">In your account</h3>
        <ul class="project-list">
          <For each={only()}>
            {(project) => (
              <li class="project-row">
                <div class="project-info">
                  <strong>{project.name}<span class="sync-badge remote">In your account only</span></strong>
                  <small>{project.configurations.map((c) => c.name).join(', ')}</small>
                </div>
                <div class="project-buttons">
                  <button
                    class="button small"
                    aria-label={`Open ${project.name} from your account`}
                    disabled={busy()}
                    onClick={() => void run(() => platform.openRemote(project.id, project.name))}
                  >Open</button>
                  <Show when={project.owner}>
                    <DeleteFromAccount platform={platform} projectId={project.id} name={project.name} />
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

/**
 * The account's deleted projects, in the Projects dialog's Recently deleted: when each is removed for good, and
 * Restore. A restored project that is open here, linked, is checked again, which clears its "deleted" conflict.
 */
export function AccountTrash(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const [entries, setEntries] = createSignal<DeletedProject[] | null>(null);
  const { busy, error, run } = createRunner();
  const reload = () => run(async () => setEntries(await platform.remote.listDeleted()));
  void reload();

  async function restore(entry: DeletedProject) {
    const restored = await run(async () => platform.announce(restoredMessage(entry, await platform.remote.restoreProject(entry.id))));
    // Read again either way: a refusal may be for one restored or removed for good meanwhile.
    await reload();
    if (!restored) return;
    if (platform.sync()?.linked()?.projectId === entry.id) platform.sync()!.opened();
    await platform.refreshAccountProjects();
  }

  return (
    <section class="account-trash" aria-labelledby="account-trash-heading">
      <h3 id="account-trash-heading">Deleted from your account</h3>
      <FormError error={error()} />
      <Show when={entries()} fallback={<Show when={!error()}><p class="layout-note">Loading…</p></Show>}>
        {(list) => (
          <Show when={list().length > 0} fallback={<p class="layout-note">Nothing was deleted from your account.</p>}>
            <ul class="project-list" aria-label="Recently deleted from your account">
              <For each={list()}>
                {(entry) => (
                  <li class="deleted-row">
                    <div class="project-info">
                      <strong>{entry.name}</strong>
                      <small>{trashNote(entry)}</small>
                    </div>
                    <div class="project-buttons">
                      <button class="button small" aria-label={`Restore ${entry.name} to your account`} disabled={busy()} onClick={() => void restore(entry)}>Restore</button>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        )}
      </Show>
    </section>
  );
}
