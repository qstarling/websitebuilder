/**
 * What the Projects dialog shows once signed in: a badge on each local project ("On this device", "Synced", "Not
 * synced") with Upload for one in no account, and the projects that are in the account only, which Open downloads
 * to this device. The local list itself stays `ProjectsMenu.tsx`'s.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import type { ProjectSummary } from './api/remote-projects';
import { attempt, FormError } from './AccountMenu';
import type { PlatformContext } from './platform';
import type { ProjectMeta } from './projects';
import { BADGE_LABELS, accountOnly, badgeOf } from './remote-list';

export function ProjectBadge(props: { platform: PlatformContext; meta: ProjectMeta }): JSX.Element {
  const platform = props.platform;
  const [busy, setBusy] = createSignal(false);
  const badge = () => {
    const user = platform.account.user();
    return user ? badgeOf(props.meta, user.id) : null;
  };

  async function upload() {
    setBusy(true);
    try {
      await platform.sync()!.upload(props.meta.id);
      platform.linkChanged();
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
        </>
      )}
    </Show>
  );
}

export function RemoteProjectsSection(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  const [projects, setProjects] = createSignal<ProjectSummary[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  void attempt(setBusy, setError, async () => setProjects(await platform.remote.listAllProjects()));

  const only = () => {
    const user = platform.account.user();
    // Read again as links change (an upload, or opening one of these).
    platform.link();
    return user ? accountOnly(platform.store.list(), projects(), user.id) : [];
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
                    onClick={() => void attempt(setBusy, setError, () => platform.openRemote(project.id, project.name))}
                  >Open</button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
