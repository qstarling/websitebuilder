/**
 * The Style panel: typography, colors, spacing, borders, shadow and background of the selected element,
 * edited per breakpoint like the Layout panel. Values can be the theme's tokens or literals; every
 * edit goes through the editor's commit path (validation, undo, saving), passed in as `api`, and a
 * value the renderer would skip is refused before it is saved.
 */

import { For, Show, createEffect, createMemo, createSignal, on, type JSX } from 'solid-js';
import type { Node } from '@portfolio-blog/document';
import { styleValueProblem } from '@portfolio-blog/renderer';
import type { ContentEditorApi } from './ContentEditor';
import { activeBreakpoint, breakpointList } from './layout-editing';
import {
  SIDES,
  boxAt,
  colorPreview,
  cssName,
  isPropertyName,
  otherProperties,
  parseStyleInput,
  setStyle,
  styleAt,
  targetLayer,
  tokenChoices,
  type StyleLayer,
  type StyleReading,
  type StyleValue,
  type TokenGroup,
} from './style-editing';

/** Types with no text of their own, so typography does not apply. */
const NO_TEXT = new Set(['image', 'vector', 'model3d']);

const CUSTOM = '__custom__';
const DEFAULT = '';

interface Choice {
  value: string;
  label: string;
}

const keywords = (...values: string[]): Choice[] => values.map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) }));

/** Every property the panel has a field for; the rest are listed under "Other properties". */
const FIELD_PROPERTIES = new Set([
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'font-style',
  'color', 'background', 'opacity',
  'margin', 'padding',
  'border-width', 'border-style', 'border-color', 'border-radius', 'box-shadow',
]);

export interface StylePanelProps {
  api: ContentEditorApi;
  node: Node;
  /** The preview frame's width: edits land on the breakpoint in effect there. */
  width: number;
  /** Whether the node lays out its children with flow rules, which set its padding. */
  flowContainer: boolean;
}

export function StylePanel(props: StylePanelProps): JSX.Element {
  const breakpoints = breakpointList();
  const active = () => activeBreakpoint(props.width, breakpoints);
  const narrowest = () => active().minWidth <= (breakpoints[0]?.minWidth ?? 0);
  const [allSizes, setAllSizes] = createSignal(false);
  // A memo, so only another element counts: an edit gives this one a new node object with the same id, and `on`
  // runs whenever its source runs again, whatever the value.
  const nodeId = createMemo(() => props.node.id);
  // Choosing "all sizes" is for the edits at hand; another element starts per breakpoint again.
  createEffect(on(nodeId, () => setAllSizes(false), { defer: true }));

  // At the narrowest breakpoint an edit already lands in `style`; only the checkbox clears the wider overrides.
  const target = () => ({ allSizes: allSizes() && !narrowest(), breakpoints });
  const fieldId = (property: string) => `style:${props.node.id}:${property}`;
  const tokens = () => props.api.document().tokens;

  /** Saves `value` (or removes the property, for `undefined`) after checking the renderer would write it. */
  function apply(property: string, value: StyleValue | undefined): boolean {
    const field = fieldId(property);
    if (value !== undefined) {
      const problem = styleValueProblem(property, value, tokens());
      if (problem) return props.api.editField(field, null, undefined, `Not saved: ${problem}.`);
    }
    const next = setStyle(props.api.document(), props.node.id, property, value, props.width, target());
    return props.api.editField(field, next, { node: props.node.id });
  }

  const reading = (property: string) => styleAt(props.node, property, props.width, breakpoints);
  /** Whether an edit here would change the layer `from`, so resetting the field removes the value. */
  const editsLayer = (property: string, from: StyleLayer) =>
    target().allSizes || targetLayer(props.node, property, props.width, target()) === from;

  function Source(sourceProps: { property: string; reading: StyleReading | undefined; label: string }) {
    return (
      <Show when={sourceProps.reading}>
        {(current) => (
          <span class="style-source">
            <span title={current().from === null ? 'Set for every size' : `Set from ${current().from} up`}>
              {current().from === null ? 'all' : `${current().from}+`}
            </span>
            <Show when={editsLayer(sourceProps.property, current().from)}>
              <button
                type="button"
                class="style-reset"
                aria-label={`Reset ${sourceProps.label}`}
                title={current().from === null ? 'Remove this style' : `Remove the ${current().from} change`}
                onClick={() => apply(sourceProps.property, undefined)}
              >×</button>
            </Show>
          </span>
        )}
      </Show>
    );
  }

  /**
   * A property chosen from the theme's tokens or fixed keywords, or typed in. `group` names the
   * tokens to offer; `color` adds a swatch and a color picker for custom values.
   */
  function ChoiceField(fieldProps: { label: string; property: string; group?: TokenGroup; options?: Choice[]; color?: boolean; placeholder?: string }) {
    const current = () => reading(fieldProps.property);
    const saved = () => (current() === undefined ? '' : String(current()!.value));
    const tokenList = () => (fieldProps.group ? tokenChoices(tokens(), fieldProps.group) : []);
    const known = () => new Set([...tokenList().map((t) => t.name), ...(fieldProps.options ?? []).map((o) => o.value)]);
    const [customOpen, setCustomOpen] = createSignal(false);
    createEffect(on(nodeId, () => setCustomOpen(false), { defer: true }));
    const isCustom = () => customOpen() || (saved() !== '' && !known().has(saved()));
    const selected = () => (isCustom() ? CUSTOM : saved());
    const swatch = () => (fieldProps.color ? colorPreview(tokens(), current()?.value) : undefined);
    const field = () => fieldId(cssName(fieldProps.property));
    return (
      <div class="style-field">
        <div class="style-label">
          <span>{fieldProps.label}</span>
          <Source property={fieldProps.property} reading={current()} label={fieldProps.label} />
        </div>
        <div class="style-control" classList={{ 'with-swatch': fieldProps.color }}>
          <Show when={fieldProps.color}>
            <input
              type="color"
              class="style-swatch"
              aria-label={`${fieldProps.label} picker`}
              value={swatch() ?? '#000000'}
              onInput={(event) => apply(fieldProps.property, event.currentTarget.value)}
            />
          </Show>
          <select
            name={`style-${cssName(fieldProps.property)}`}
            aria-label={fieldProps.label}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === CUSTOM) {
                setCustomOpen(true);
                return;
              }
              setCustomOpen(false);
              apply(fieldProps.property, value === DEFAULT ? undefined : value);
            }}
          >
            {/* `selected` on each option rather than `value` on the select: the options are rendered
                after the select, so a value set first would match none of them. */}
            <option value={DEFAULT} selected={selected() === DEFAULT}>Default</option>
            <Show when={tokenList().length > 0}>
              <optgroup label="Theme">
                <For each={tokenList()}>{(token) => <option value={token.name} selected={selected() === token.name}>{token.name} · {token.value}</option>}</For>
              </optgroup>
            </Show>
            <For each={fieldProps.options ?? []}>{(option) => <option value={option.value} selected={selected() === option.value}>{option.label}</option>}</For>
            <option value={CUSTOM} selected={selected() === CUSTOM}>Custom…</option>
          </select>
        </div>
        <Show when={isCustom()}>
          <input
            class="style-custom"
            name={`style-${cssName(fieldProps.property)}-custom`}
            aria-label={`${fieldProps.label} value`}
            placeholder={fieldProps.placeholder}
            value={known().has(saved()) ? '' : saved()}
            aria-invalid={props.api.isInvalid(field())}
            onInput={(event) => apply(fieldProps.property, parseStyleInput(event.currentTarget.value))}
            onChange={(event) => props.api.revertIfInvalid(field(), event.currentTarget, saved())}
          />
        </Show>
        <props.api.FieldError field={field()} />
      </div>
    );
  }

  /** Margin or padding: all sides at once, or each side, as a spacing token or a number of pixels. */
  function BoxField(fieldProps: { box: 'margin' | 'padding'; label: string }) {
    const sides = () => boxAt(props.node, fieldProps.box, props.width, breakpoints);
    const shared = () => {
      const values = SIDES.map((side) => sides()[side]);
      const first = values[0];
      return first && values.every((v) => v && String(v.value) === String(first.value)) ? first : undefined;
    };
    const anySide = () => SIDES.map((side) => sides()[side]).find((v) => v !== undefined);
    const listId = () => `spacing-tokens-${fieldProps.box}`;
    const field = (property: string) => fieldId(property);
    const sideInput = (property: string, value: () => string, label: string, placeholder?: string) => (
      <label>{label}
        <input
          name={`style-${property}`}
          list={listId()}
          value={value()}
          placeholder={placeholder}
          aria-invalid={props.api.isInvalid(field(property))}
          onInput={(event) => apply(property, parseStyleInput(event.currentTarget.value))}
          onChange={(event) => props.api.revertIfInvalid(field(property), event.currentTarget, value())}
        />
      </label>
    );
    return (
      <div class="style-field">
        <div class="style-label">
          <span>{fieldProps.label}</span>
          <Source property={fieldProps.box} reading={shared() ?? anySide()} label={fieldProps.label} />
        </div>
        <datalist id={listId()}>
          <For each={tokenChoices(tokens(), 'spacing')}>{(token) => <option value={token.name} label={token.value} />}</For>
        </datalist>
        <div class="box-grid">
          {sideInput(fieldProps.box, () => (shared() ? String(shared()!.value) : ''), 'All', anySide() && !shared() ? '–' : '0')}
          <For each={SIDES}>
            {(side) => sideInput(`${fieldProps.box}-${side}`, () => (sides()[side] === undefined ? '' : String(sides()[side]!.value)), side.charAt(0).toUpperCase() + side.slice(1), '0')}
          </For>
        </div>
        <props.api.FieldError field={fieldId(fieldProps.box)} prefix />
      </div>
    );
  }

  /** Properties set on the element that have no field above, editable as text, and a row to add one. */
  function OtherProperties() {
    const list = () => otherProperties(props.node, props.width, FIELD_PROPERTIES, breakpoints);
    const [name, setName] = createSignal('');
    const [value, setValue] = createSignal('');
    const [addError, setAddError] = createSignal<string | null>(null);
    function add(event: Event) {
      event.preventDefault();
      const property = cssName(name());
      const parsed = parseStyleInput(value());
      if (!isPropertyName(name())) return setAddError('Enter a CSS property name, like max-width.');
      if (parsed === undefined) return setAddError('Enter a value.');
      const problem = styleValueProblem(property, parsed, tokens());
      if (problem) return setAddError(`Not added: ${problem}.`);
      if (apply(property, parsed)) {
        setName('');
        setValue('');
        setAddError(null);
      }
    }
    return (
      <details class="style-other" open={list().length > 0}>
        <summary>Other properties{list().length > 0 ? ` (${list().length})` : ''}</summary>
        <For each={list().map((item) => item.property)}>
          {(property) => {
            const current = () => list().find((item) => item.property === property)?.reading;
            const saved = () => (current() === undefined ? '' : String(current()!.value));
            return (
              <div class="style-field">
                <div class="style-label">
                  <code>{property}</code>
                  <Source property={property} reading={current()} label={property} />
                </div>
                <input
                  name={`style-${property}`}
                  aria-label={property}
                  value={saved()}
                  aria-invalid={props.api.isInvalid(fieldId(property))}
                  onInput={(event) => {
                    const parsed = parseStyleInput(event.currentTarget.value);
                    // Emptying the field is not removing the property: that is what × is for.
                    if (parsed !== undefined) apply(property, parsed);
                  }}
                  onChange={(event) => props.api.revertIfInvalid(fieldId(property), event.currentTarget, saved())}
                />
                <props.api.FieldError field={fieldId(property)} />
              </div>
            );
          }}
        </For>
        <form class="style-add" onSubmit={add}>
          <input name="style-new-property" aria-label="New property" placeholder="property" value={name()} onInput={(e) => setName(e.currentTarget.value)} />
          <input name="style-new-value" aria-label="New value" placeholder="value" value={value()} onInput={(e) => setValue(e.currentTarget.value)} />
          <button type="submit" class="button small ghost">Add</button>
        </form>
        <Show when={addError()}>{(message) => <small class="field-error" role="alert">{message()}</small>}</Show>
      </details>
    );
  }

  return (
    <div class="property-section style-section">
      <h3>Style <small>Editing {active().name} · {props.width}px</small></h3>
      <Show when={!narrowest()} fallback={<p class="layout-note">Changes apply at every size; switch to Tablet or Desktop to change them for wider screens only.</p>}>
        <p class="layout-note">
          {allSizes()
            ? 'Changes apply at every size, replacing any per-breakpoint changes.'
            : `Changes to a style that is already set apply from ${active().name} up; a new style applies at every size.`}
        </p>
        <label class="checkbox">
          <input type="checkbox" name="style-all-sizes" checked={allSizes()} onChange={(event) => setAllSizes(event.currentTarget.checked)} />
          Change every size
        </label>
      </Show>

      <Show when={!NO_TEXT.has(props.node.type)}>
        <h4>Typography</h4>
        <ChoiceField label="Font" property="font-family" group="fontFamily" placeholder="Georgia, serif" />
        <div class="field-grid">
          <ChoiceField label="Size" property="font-size" group="fontSize" placeholder="24 or 1.5rem" />
          <ChoiceField label="Weight" property="font-weight" group="fontWeight" placeholder="600" />
          <ChoiceField label="Line height" property="line-height" group="lineHeight" placeholder="1.4" />
          <ChoiceField label="Letter spacing" property="letter-spacing" options={keywords('normal')} placeholder="0.05em" />
          <ChoiceField label="Align" property="text-align" options={keywords('left', 'center', 'right', 'justify')} />
          <ChoiceField label="Case" property="text-transform" options={keywords('none', 'uppercase', 'lowercase', 'capitalize')} />
          <ChoiceField label="Style" property="font-style" options={keywords('normal', 'italic')} />
        </div>
        <ChoiceField label="Text color" property="color" group="color" color placeholder="#333 or rgb(0 0 0)" />
      </Show>

      <h4>Spacing</h4>
      <BoxField box="margin" label="Margin" />
      <Show when={!props.flowContainer} fallback={<p class="layout-note">Padding is set by the flow layout in the Layout panel.</p>}>
        <BoxField box="padding" label="Padding" />
      </Show>

      <h4>Background and border</h4>
      <ChoiceField label="Background" property="background" group="color" color options={keywords('transparent')} placeholder="#fff or linear-gradient(…)" />
      <div class="field-grid">
        <ChoiceField label="Width" property="border-width" placeholder="1" />
        <ChoiceField label="Line" property="border-style" options={keywords('none', 'solid', 'dashed', 'dotted', 'double')} />
        <ChoiceField label="Radius" property="border-radius" group="radius" placeholder="8 or 50%" />
        <ChoiceField label="Opacity" property="opacity" placeholder="0 to 1" />
      </div>
      <ChoiceField label="Border color" property="border-color" group="color" color placeholder="#ddd" />
      <ChoiceField label="Shadow" property="box-shadow" group="shadow" options={keywords('none')} placeholder="0 2px 8px rgba(0, 0, 0, 0.1)" />

      <OtherProperties />
    </div>
  );
}
