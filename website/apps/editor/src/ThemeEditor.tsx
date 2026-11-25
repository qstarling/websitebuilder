/**
 * The Theme panel: every token group the theme tokens schema has (colors, fonts, font sizes,
 * weights and line heights, spacing, corner radius and shadows), edited in place. The canvas is
 * rendered from the document, so it shows each change as it is typed; the Style panel offers the
 * same tokens by name. Every edit goes through the editor's commit path (validation, undo,
 * saving), passed in as `api`, and a value the renderer would skip is refused before it is saved.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import type { ContentEditorApi } from './ContentEditor';
import {
  THEME_GROUPS,
  addGroup,
  allowsCustomTokens,
  customNameProblem,
  groupValues,
  isDefaultGroup,
  isOptionalGroup,
  parseTokenInput,
  pickerColor,
  removeToken,
  resetGroup,
  setToken,
  tokenRows,
  tokenUsage,
  type ThemeGroup,
  type ThemeGroupId,
  type TokenRow,
  type TokenValue,
} from './theme-editing';

export interface ThemeEditorProps {
  api: ContentEditorApi;
}

const TOKENS_CHECK = { tokens: true } as const;

/** The field key of one token, for its error message and for grouping keystrokes into one undo step. */
export function tokenField(id: ThemeGroupId, key: string): string {
  return `theme:${id}:${key}`;
}

/** A label for a token key: `textPrimary` reads as "text primary". */
function keyLabel(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/-/g, ' ').toLowerCase();
}

export function ThemeEditor(props: ThemeEditorProps): JSX.Element {
  const { api } = props;
  const tokens = () => api.document().tokens;

  /** Saves typed text as token `key`, or marks the field with why it was not saved. */
  function apply(id: ThemeGroupId, key: string, input: string): boolean {
    const field = tokenField(id, key);
    const parsed = parseTokenInput(id, key, input);
    if (!parsed.ok) return api.editField(field, null, undefined, parsed.message);
    return api.editField(field, setToken(api.document(), id, key, parsed.value), TOKENS_CHECK);
  }

  /** A small live sample of a token beside its field, drawn with the value itself. */
  function Sample(sampleProps: { group: ThemeGroup; value: TokenValue | undefined }): JSX.Element {
    const value = () => sampleProps.value;
    const px = () => (typeof value() === 'number' ? `${value()}px` : undefined);
    return (
      <Show when={value() !== undefined}>
        {(() => {
          switch (sampleProps.group.id) {
            case 'colors':
              // The picker shows hex colors; anything else (rgb(), named colors) gets a swatch of its own.
              return <Show when={pickerColor(value()) === undefined}><span class="token-sample swatch" style={{ background: String(value()) }} /></Show>;
            case 'fontFamily':
              return <span class="token-sample text" style={{ 'font-family': String(value()) }}>Aa</span>;
            case 'fontSize':
              return <span class="token-sample text" style={{ 'font-size': `${Math.min(Number(value()), 32)}px` }}>Aa</span>;
            case 'fontWeight':
              return <span class="token-sample text" style={{ 'font-weight': String(value()) }}>Aa</span>;
            case 'lineHeight':
              return <span class="token-sample lines" style={{ 'line-height': String(value()) }}>≡<br />≡</span>;
            case 'spacing':
              return <span class="token-sample bar"><span style={{ width: `${Math.min(Number(value()), 48)}px` }} /></span>;
            case 'radii':
              return <span class="token-sample box" style={{ 'border-radius': px() }} />;
            case 'shadows':
              return <span class="token-sample box raised" style={{ 'box-shadow': String(value()) }} />;
          }
        })()}
      </Show>
    );
  }

  function TokenField(fieldProps: { group: ThemeGroup; row: TokenRow }): JSX.Element {
    const group = fieldProps.group;
    const key = fieldProps.row.key;
    const field = tokenField(group.id, key);
    const value = () => groupValues(tokens(), group.id)?.[key];
    const saved = () => (value() === undefined ? '' : String(value()));
    const uses = () => tokenUsage(api.document(), group.id, key);
    const removable = () => !fieldProps.row.required && value() !== undefined;
    function remove() {
      if (uses() > 0) return;
      api.commit(removeToken(api.document(), group.id, key), TOKENS_CHECK);
    }
    return (
      <div class="token-field" data-token={`${group.id}.${key}`}>
        <div class="token-label">
          <span>{keyLabel(key)}</span>
          <Show when={fieldProps.row.custom}><small class="token-tag">custom</small></Show>
          <Show when={uses() > 0}><small class="token-uses" title="Elements whose style names this token">{uses()} {uses() === 1 ? 'use' : 'uses'}</small></Show>
          <Show when={removable()}>
            <button
              type="button"
              class="style-reset"
              aria-label={`Remove ${keyLabel(key)}`}
              disabled={uses() > 0}
              title={uses() > 0 ? 'Elements use this token: change their style first' : 'Remove this token'}
              onClick={remove}
            >×</button>
          </Show>
        </div>
        <div class="token-control" classList={{ 'with-picker': group.kind === 'color' }}>
          <Show when={group.kind === 'color'}>
            <input
              type="color"
              class="style-swatch"
              aria-label={`${keyLabel(key)} color picker`}
              value={pickerColor(value()) ?? '#000000'}
              onInput={(event) => apply(group.id, key, event.currentTarget.value)}
            />
          </Show>
          <input
            name={`token-${group.id}-${key}`}
            aria-label={keyLabel(key)}
            type={group.kind === 'number' ? 'number' : 'text'}
            min={group.kind === 'number' ? 0 : undefined}
            max={group.max}
            step={group.step}
            value={saved()}
            placeholder={value() === undefined ? 'Not set' : undefined}
            aria-invalid={api.isInvalid(field)}
            onInput={(event) => apply(group.id, key, event.currentTarget.value)}
            onChange={(event) => api.revertIfInvalid(field, event.currentTarget, saved())}
          />
          <Show when={group.unit}><span class="token-unit">{group.unit}</span></Show>
          <Sample group={group} value={value()} />
        </div>
        <api.FieldError field={field} />
      </div>
    );
  }

  /** The row that adds a custom color: a name and a value. */
  function AddCustom(addProps: { group: ThemeGroup }): JSX.Element {
    const [name, setName] = createSignal('');
    const [value, setValue] = createSignal('#000000');
    const [error, setError] = createSignal<string | null>(null);
    function add(event: Event) {
      event.preventDefault();
      const id = addProps.group.id;
      const nameProblem = customNameProblem(tokens(), id, name());
      if (nameProblem) return setError(nameProblem);
      const key = name().trim();
      const parsed = parseTokenInput(id, key, value());
      if (!parsed.ok) return setError(parsed.message.replace(/^Not saved/, 'Not added'));
      if (!api.commit(setToken(api.document(), id, key, parsed.value), TOKENS_CHECK)) return setError('Not added: the theme would not be valid.');
      setName('');
      setError(null);
    }
    return (
      <form class="token-add" onSubmit={add}>
        <input type="color" class="style-swatch" aria-label="New color picker" value={pickerColor(value()) ?? '#000000'} onInput={(e) => setValue(e.currentTarget.value)} />
        <input name="token-new-name" aria-label="New color name" placeholder="new color name" value={name()} onInput={(e) => { setName(e.currentTarget.value); setError(null); }} />
        <input name="token-new-value" aria-label="New color value" value={value()} onInput={(e) => { setValue(e.currentTarget.value); setError(null); }} />
        <button type="submit" class="button small ghost">Add</button>
        <Show when={error()}>{(message) => <small class="field-error" role="alert">{message()}</small>}</Show>
      </form>
    );
  }

  function GroupSection(sectionProps: { group: ThemeGroup }): JSX.Element {
    const group = sectionProps.group;
    const present = () => groupValues(tokens(), group.id) !== undefined;
    const rows = () => tokenRows(tokens(), group.id);
    return (
      <section class="property-section theme-group" data-group={group.id}>
        <h3>
          {group.label}
          <Show when={present() && !isDefaultGroup(tokens(), group.id)}>
            <button
              type="button"
              class="link-button"
              title="Put this group's tokens back to their default values"
              onClick={() => api.commit(resetGroup(api.document(), group.id), TOKENS_CHECK)}
            >Reset</button>
          </Show>
        </h3>
        <p class="layout-note">{group.hint}</p>
        <Show
          when={present()}
          fallback={
            <Show when={isOptionalGroup(group.id)}>
              <p class="layout-note">This site has no {group.label.toLowerCase()} tokens yet.</p>
              <button type="button" class="button small" onClick={() => api.commit(addGroup(api.document(), group.id), TOKENS_CHECK)}>
                Add {group.label.toLowerCase()} tokens
              </button>
            </Show>
          }
        >
          <For each={rows().map((row) => row.key)}>
            {(key) => {
              const row = () => rows().find((r) => r.key === key)!;
              return <Show when={rows().some((r) => r.key === key)}><TokenField group={group} row={row()} /></Show>;
            }}
          </For>
          <Show when={allowsCustomTokens(group.id)}><AddCustom group={group} /></Show>
        </Show>
      </section>
    );
  }

  return (
    <div class="theme-editor">
      <p class="layout-note theme-intro">
        Changes show on the canvas as you type, wherever an element uses the token, and the Style panel offers these tokens by name.
      </p>
      <For each={THEME_GROUPS}>{(group) => <GroupSection group={group} />}</For>
    </div>
  );
}
