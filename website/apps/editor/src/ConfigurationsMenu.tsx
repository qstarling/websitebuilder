/**
 * The configuration switcher in the top bar (`main ▾`): a project's named configurations (`main`, `dark-theme`...),
 * each with a history of its own. Switching sends this configuration's work first, then opens the other's latest
 * revision. New, rename and delete (never `main`). All of it needs the server, so it is disabled offline.
 */

import { For, Show, createSignal, onCleanup, type JSX } from 'solid-js';
import { CONFIGURATION_NAME, MAIN_CONFIGURATION, type Configuration } from './api/remote-projects';
import { DeleteButton, FormError, closeOnOutside, createRunner, readForm } from './account-ui';
import type { PlatformContext } from './platform';
import type { RemoteLink } from './projects';

const NAME_RULE = '1 to 40 lowercase letters, digits and hyphens, starting with a letter or digit.';

export function ConfigurationsMenu(props: { platform: PlatformContext; link: RemoteLink }): JSX.Element {
  const platform = props.platform;
  const [open, setOpen] = createSignal(false);
  const [configurations, setConfigurations] = createSignal<Configuration[]>([]);
  const { busy, error, setError, run } = createRunner();
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);
  let menu: HTMLDivElement | undefined;

  onCleanup(closeOnOutside(() => menu, open, () => setOpen(false)));

  const reload = async () => setConfigurations(await platform.remote.listConfigurations(props.link.projectId));

  function toggle() {
    if (open()) {
      setOpen(false);
      return;
    }
    setRenaming(null);
    setConfirmDelete(null);
    setOpen(true);
    void run(reload);
  }

  /** Sends this configuration's work, then opens `name`'s latest revision. */
  const switchTo = (name: string) => run(async () => {
    await platform.sync()!.switchConfiguration(name);
    setOpen(false);
    platform.announce(`Switched to the ${name} configuration.`);
  });

  /** Whether `name` may name a configuration; if not, the menu says why. */
  function validName(name: string): boolean {
    const valid = CONFIGURATION_NAME.test(name);
    if (!valid) setError(`A configuration’s name is ${NAME_RULE}`);
    return valid;
  }

  function create(event: SubmitEvent) {
    const name = readForm(event)('configuration-name');
    if (!validName(name)) return;
    void run(async () => {
      const sync = platform.sync()!;
      // It starts from this configuration's latest work, so that is sent first.
      platform.flushSave();
      await sync.push(platform.project().id, { wait: true });
      const from = sync.linked();
      if (!from) return;
      await platform.remote.createConfiguration(from.projectId, name, from.head);
      await sync.switchConfiguration(name);
      setOpen(false);
      platform.announce(`Made the ${name} configuration from ${from.configuration}, and switched to it.`);
    });
  }

  function rename(from: string, event: SubmitEvent) {
    const to = readForm(event)('name');
    if (!validName(to)) return;
    void run(async () => {
      await platform.remote.renameConfiguration(props.link.projectId, from, to);
      // The open one's new name is where its next push goes.
      const current = platform.store.get(platform.project().id)?.remote;
      if (current && current.configuration === from) {
        platform.store.setRemote(platform.project().id, { ...current, configuration: to });
        platform.linkChanged();
      }
      setRenaming(null);
      await reload();
    });
  }

  function remove(name: string) {
    if (confirmDelete() !== name) {
      setConfirmDelete(name);
      return;
    }
    setConfirmDelete(null);
    void run(async () => {
      await platform.remote.deleteConfiguration(props.link.projectId, name);
      await reload();
      platform.announce(`Deleted the ${name} configuration. Its revisions stay in the project’s history.`);
    });
  }

  return (
    <div class="configuration-menu" ref={menu}>
      <button
        class="button ghost configuration-button"
        aria-label={`Configuration: ${props.link.configuration}`}
        aria-expanded={open()}
        aria-describedby={platform.online() ? undefined : 'configuration-offline'}
        disabled={!platform.online()}
        title={platform.online() ? 'Switch, make, rename or delete configurations' : undefined}
        onClick={toggle}
      >{props.link.configuration}</button>
      <Show when={!platform.online()}>
        <span id="configuration-offline" class="visually-hidden">Configurations need a connection to your account.</span>
      </Show>
      <Show when={open()}>
        <div class="configuration-list">
          <FormError error={error()} />
          <ul class="account-list">
            <For each={configurations()}>
              {(configuration) => {
                const current = () => configuration.name === props.link.configuration;
                return (
                  <li class="account-row" classList={{ current: current() }}>
                    <Show when={renaming() === configuration.name} fallback={
                      <button
                        class="button small ghost"
                        aria-current={current()}
                        disabled={busy() || current()}
                        onClick={() => void switchTo(configuration.name)}
                      >{configuration.name}</button>
                    }>
                      <form class="account-inline-form" onSubmit={(event) => rename(configuration.name, event)}>
                        <input name="name" aria-label={`New name for ${configuration.name}`} value={configuration.name} required />
                        <button type="submit" class="button small" disabled={busy()}>Rename</button>
                      </form>
                    </Show>
                    <Show when={configuration.name !== MAIN_CONFIGURATION && renaming() !== configuration.name}>
                      <span class="account-row-buttons">
                        <button class="button small ghost" aria-label={`Rename ${configuration.name}`} onClick={() => setRenaming(configuration.name)}>Rename</button>
                        <DeleteButton
                          name={configuration.name}
                          confirming={confirmDelete() === configuration.name}
                          describedBy={current() ? 'configuration-delete-open' : undefined}
                          disabled={busy() || current()}
                          onClick={() => remove(configuration.name)}
                        />
                      </span>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
          <p id="configuration-delete-open" class="account-note">The open configuration cannot be deleted: switch to another first.</p>
          <form class="account-inline-form" onSubmit={create}>
            <label>New configuration<input name="configuration-name" placeholder="dark-theme" autocomplete="off" /></label>
            <button type="submit" class="button small primary" disabled={busy()}>Create and switch</button>
          </form>
        </div>
      </Show>
    </div>
  );
}
