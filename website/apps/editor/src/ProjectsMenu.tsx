/** The project switcher in the top bar, and the Projects dialog it opens. State lives in `projects-menu.ts`. */

import { For, Show, createComponent, type Accessor, type JSX } from 'solid-js';
import { OnDemandPanel, onDemand } from './on-demand';
import { describeAge, type ProjectMeta } from './projects';
import type { ProjectsMenu } from './projects-menu';

/** The Recently deleted section, fetched the first time the dialog shows it. */
const recentlyDeleted = onDemand(() => import('./RecentlyDeleted').then((module) => module.default), 'The recently deleted projects');

export function ProjectSwitcher(props: { menu: ProjectsMenu; project: Accessor<ProjectMeta> }) {
  return (
    <button
      class="project-switcher"
      aria-label={`Projects: ${props.project().name}`}
      title="Open, create, rename or delete projects"
      onClick={() => props.menu.show()}
    >
      <span class="project-name">{props.project().name}</span>
    </button>
  );
}

/**
 * What the account side (platform.tsx) adds to the dialog once loaded: each row's sync badge, the account's projects,
 * and the account's deleted projects, shown in Recently deleted.
 */
export interface ProjectsExtras {
  Badge(props: { meta: ProjectMeta }): JSX.Element;
  RemoteSection(): JSX.Element;
  TrashSection(): JSX.Element;
}

export function ProjectsDialog(props: { menu: ProjectsMenu; project: Accessor<ProjectMeta>; persistent: boolean; extras?: ProjectsExtras | null }) {
  const menu = props.menu;
  return (
    <Show when={menu.isOpen()}>
      <div class="modal-backdrop" onMouseDown={menu.close}>
        <div class="modal projects-modal" role="dialog" aria-label="Projects" onMouseDown={(event) => event.stopPropagation()}>
          <div class="modal-heading">
            <h2>Projects</h2>
            <button class="icon-button" aria-label="Close" onClick={menu.close}>×</button>
          </div>
          <div class="projects-actions">
            <button class="button primary" onClick={() => menu.newProject('blank')}>New blank project</button>
            <button class="button ghost" onClick={() => menu.newProject('sample')}>New from sample</button>
          </div>
          <Show when={menu.error()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
          <Show when={!props.persistent}>
            <p class="import-warning">This browser is not letting the editor use storage, so projects last only until this tab closes. Export anything you want to keep.</p>
          </Show>
          <ul class="project-list">
            <For each={menu.projects()}>
              {(meta) => (
                <li class="project-row" classList={{ current: meta.id === props.project().id }} data-project-id={meta.id}>
                  <Show when={menu.renaming() === meta.id} fallback={
                    <div class="project-info">
                      <strong>{meta.name}</strong>
                      <small>{meta.id === props.project().id ? 'Open now · ' : ''}Edited {describeAge(meta.updatedAt)}</small>
                      <Show when={props.extras}>{(extras) => createComponent(extras().Badge, { meta })}</Show>
                    </div>
                  }>
                    <input
                      class="project-rename"
                      aria-label="Project name"
                      value={meta.name}
                      ref={(el) => queueMicrotask(() => { el.focus(); el.select(); })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') menu.renameProject(meta.id, event.currentTarget.value);
                        else if (event.key === 'Escape') { event.stopPropagation(); menu.setRenaming(null); }
                      }}
                      onBlur={(event) => { if (menu.renaming() === meta.id) menu.renameProject(meta.id, event.currentTarget.value); }}
                    />
                  </Show>
                  <Show when={menu.confirmDelete() === meta.id} fallback={
                    <div class="project-buttons">
                      <button class="button small" onClick={() => menu.openProject(meta.id)} disabled={meta.id === props.project().id}>Open</button>
                      <button class="button small ghost" onClick={() => menu.setRenaming(meta.id)}>Rename</button>
                      <button class="button small ghost" onClick={() => menu.duplicateProject(meta.id)}>Duplicate</button>
                      <button class="button small ghost danger-text" onClick={() => void menu.deleteProject(meta.id)}>Delete</button>
                    </div>
                  }>
                    <div class="project-buttons confirm-delete" role="alert">
                      <span>Delete for good?</span>
                      <button class="button small ghost" onClick={() => menu.setConfirmDelete(null)}>Keep</button>
                      <button class="button small primary confirm" onClick={() => void menu.deleteProject(meta.id)}>Delete project</button>
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          {/* The device's part where its IndexedDB works, the account's once signed in: either alone. */}
          <Show when={menu.safety() || props.extras}>
            <OnDemandPanel
              component={recentlyDeleted}
              props={{ get safety() { return menu.safety(); }, menu, get account() { return props.extras?.TrashSection; } }}
              what="recently deleted projects"
            />
          </Show>
          <Show when={props.extras}>{(extras) => createComponent(extras().RemoteSection, {})}</Show>
        </div>
      </div>
    </Show>
  );
}
