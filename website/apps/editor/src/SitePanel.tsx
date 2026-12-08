/**
 * The Site tab: the site's name, its navigation links, and the header and footer every page, post, listing and tag
 * page shares (`SiteDocument.site`). Loaded the first time the tab opens. Everything works from the keyboard: links
 * are reordered with Move up and Move down, which keep focus on the moved link. The model is `site-editing.ts`.
 */

import { For, Index, Show, type JSX } from 'solid-js';
import { addNavItem, getSite, moveNavItem, removeNavItem, setSiteName, updateNavItem, type NavItem } from '@portfolio-blog/document';
import type { ContentEditorApi } from './ContentEditor';
import { componentName, listComponents } from './components';
import {
  ADDRESS_OPTION,
  addAllPages,
  createHeaderComponent,
  editFooter,
  newNavItem,
  regionMode,
  siteNotes,
  targetFor,
  targetOptions,
  targetValue,
  unlinkedPages,
  withRegionComponent,
  withRegionMode,
  type RegionMode,
  type SiteRegion,
} from './site-editing';
import './site-panel.css';

export interface SitePanelProps {
  api: ContentEditorApi;
  /** Opens a component on the canvas. */
  editComponent(id: string): void;
}

const MODES: Record<SiteRegion, { mode: RegionMode; label: string }[]> = {
  header: [
    { mode: 'none', label: 'None' },
    { mode: 'built-in', label: 'Name and navigation' },
    { mode: 'custom', label: 'Custom component' },
  ],
  footer: [
    { mode: 'none', label: 'None' },
    { mode: 'built-in', label: 'Text and links' },
    { mode: 'custom', label: 'Custom component' },
  ],
};

/** The radios of the header or footer, its component when it shows one, and `children` for the built-in one. */
function RegionFields(props: SitePanelProps & { region: SiteRegion; legend: string; children: JSX.Element }): JSX.Element {
  const { api } = props;
  const settings = () => getSite(api.document())[props.region];
  const mode = () => regionMode(settings());
  const components = () => listComponents(api.document());
  const component = () => settings()?.component ?? '';
  return (
    <fieldset class="site-fieldset">
      <legend>{props.legend}</legend>
      <For each={MODES[props.region]}>
        {(option) => (
          <label class="checkbox">
            <input
              type="radio"
              name={`site-${props.region}`}
              value={option.mode}
              checked={mode() === option.mode}
              disabled={option.mode === 'custom' && components().length === 0}
              onChange={() => api.commit(withRegionMode(api.document(), props.region, option.mode))}
            />
            {option.label}
          </label>
        )}
      </For>
      <Show when={mode() === 'custom'}>
        <label>Component
          <select value={component()} onChange={(event) => api.commit(withRegionComponent(api.document(), props.region, event.currentTarget.value))}>
            <Show when={!components().some((node) => node.id === component())}>
              <option value={component()} disabled>Missing component</option>
            </Show>
            <For each={components()}>{(node) => <option value={node.id}>{componentName(node)}</option>}</For>
          </select>
        </label>
        <button class="button small" disabled={!components().some((node) => node.id === component())} onClick={() => props.editComponent(component())}>Edit component</button>
      </Show>
      <Show when={mode() === 'built-in'}>{props.children}</Show>
    </fieldset>
  );
}

/** One navigation link: its label, where it goes, and the buttons that move and remove it. */
function NavRow(props: { api: ContentEditorApi; item: NavItem; index: number; count: number; focus(index: number, action: string): void }): JSX.Element {
  const { api } = props;
  const field = (name: string) => `site:nav:${props.index}:${name}`;
  const value = () => targetValue(props.item);
  const edit = (name: 'label' | 'url', text: string) => api.editField(field(name), updateNavItem(api.document(), props.index, { [name]: text }));
  const move = (to: number, action: string) => {
    if (to < 0 || to >= props.count) return;
    if (api.commit(moveNavItem(api.document(), props.index, to))) props.focus(to, action);
  };
  const remove = () => {
    const label = props.item.label;
    if (!api.commit(removeNavItem(api.document(), props.index))) return;
    api.removed(`Link “${label}” removed`);
    props.focus(props.index, 'label');
  };
  const button = (action: string, label: string, onClick: () => void, disabled = false) => (
    <button class="button small ghost" data-action={action} aria-label={`${label} “${props.item.label}”`} aria-disabled={disabled ? 'true' : undefined} onClick={onClick}>{label}</button>
  );
  return (
    <li class="site-nav-row">
      <label>Label
        <input
          data-action="label"
          value={props.item.label}
          aria-invalid={api.isInvalid(field('label'))}
          onInput={(event) => edit('label', event.currentTarget.value)}
          onChange={(event) => api.revertIfInvalid(field('label'), event.currentTarget, props.item.label)}
        />
        <api.FieldError field={field('label')} />
      </label>
      <label>Links to
        <select value={value()} onChange={(event) => api.commit(updateNavItem(api.document(), props.index, targetFor(event.currentTarget.value, props.item)))}>
          <For each={targetOptions(api.document())}>{(option) => <option value={option.value}>{option.label}</option>}</For>
          <Show when={!targetOptions(api.document()).some((option) => option.value === value())}>
            <option value={value()} disabled>Missing page or listing</option>
          </Show>
        </select>
      </label>
      <Show when={value() === ADDRESS_OPTION}>
        <label>Address
          <input
            value={props.item.url ?? ''}
            aria-invalid={api.isInvalid(field('url'))}
            onInput={(event) => edit('url', event.currentTarget.value)}
            onChange={(event) => api.revertIfInvalid(field('url'), event.currentTarget, props.item.url ?? '')}
          />
          <api.FieldError field={field('url')} />
        </label>
      </Show>
      <div class="site-nav-actions">
        {button('up', 'Move up', () => move(props.index - 1, 'up'), props.index === 0)}
        {button('down', 'Move down', () => move(props.index + 1, 'down'), props.index === props.count - 1)}
        {button('remove', 'Remove', remove)}
      </div>
    </li>
  );
}

export function SitePanel(props: SitePanelProps): JSX.Element {
  const { api } = props;
  const site = () => getSite(api.document());
  const nav = () => site().nav ?? [];
  let list!: HTMLOListElement;
  let addLink!: HTMLButtonElement;

  /** Focuses `action`'s control in row `index`, or "Add link" past the last row. */
  function focus(index: number, action: string) {
    const row = list.children[index];
    const target = row?.querySelector<HTMLElement>(`[data-action="${action}"]`);
    (target ?? addLink).focus();
  }

  function add() {
    if (api.commit(addNavItem(api.document(), newNavItem(api.document())))) focus(nav().length - 1, 'label');
  }

  function makeHeader() {
    const made = createHeaderComponent(api.document());
    api.commit(withRegionComponent(made.document, 'header', made.id));
  }

  return (
    <div class="site-panel">
      <div class="property-section">
        <h3>Site</h3>
        <label>Site name
          <input
            name="site-name"
            value={site().name ?? ''}
            aria-invalid={api.isInvalid('site:name')}
            onInput={(event) => api.editField('site:name', setSiteName(api.document(), event.currentTarget.value))}
            onChange={(event) => api.revertIfInvalid('site:name', event.currentTarget, site().name ?? '')}
          />
          <api.FieldError field="site:name" />
        </label>
      </div>
      <div class="property-section">
        <RegionFields {...props} region="header" legend="Header">
          <button class="button small ghost" onClick={makeHeader}>Make a custom header from this</button>
        </RegionFields>
      </div>
      <div class="property-section">
        <h3>Navigation</h3>
        <ol class="site-nav-list" aria-label="Navigation links" ref={list}>
          <Index each={nav()}>
            {(item, index) => <NavRow api={api} item={item()} index={index} count={nav().length} focus={focus} />}
          </Index>
        </ol>
        <div class="site-nav-actions">
          <button class="button small" ref={addLink} onClick={add}>Add link</button>
          <button class="button small ghost" disabled={unlinkedPages(api.document()).length === 0} onClick={() => api.commit(addAllPages(api.document()))}>Add all pages</button>
        </div>
      </div>
      <div class="property-section">
        <RegionFields {...props} region="footer" legend="Footer">
          <label>Footer text
            <textarea
              rows={2}
              value={site().footer?.text ?? ''}
              aria-invalid={api.isInvalid('site:footer:text')}
              onInput={(event) => api.editField('site:footer:text', editFooter(api.document(), { text: event.currentTarget.value }))}
              onChange={(event) => api.revertIfInvalid('site:footer:text', event.currentTarget, site().footer?.text ?? '')}
            />
            <api.FieldError field="site:footer:text" />
          </label>
          <label class="checkbox">
            <input type="checkbox" checked={site().footer?.nav === true} onChange={(event) => api.commit(editFooter(api.document(), { nav: event.currentTarget.checked }))} />
            Repeat the navigation
          </label>
        </RegionFields>
      </div>
      <Show when={siteNotes(api.document()).length > 0}>
        <div class="property-section">
          <For each={siteNotes(api.document())}>{(note) => <p class="layout-note">{note}</p>}</For>
        </div>
      </Show>
    </div>
  );
}
