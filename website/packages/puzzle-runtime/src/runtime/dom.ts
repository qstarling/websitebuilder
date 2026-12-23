/** A little DOM building: an element with attributes (`undefined` ones left out) and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  name: K,
  attributes: Record<string, string | undefined> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) if (value !== undefined) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

/** A plain button that calls `action` when pressed. */
export function button(label: string, action: () => void, attributes: Record<string, string | undefined> = {}): HTMLButtonElement {
  const element = el('button', { type: 'button', ...attributes }, label);
  element.addEventListener('click', action);
  return element;
}

/** A form of one labelled text field and a submit button; `submit` gets the field's value. */
export function textForm(label: string, action: string, submit: (value: string, input: HTMLInputElement) => void, attributes: Record<string, string> = {}): HTMLFormElement {
  const input = el('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...attributes });
  const form = el('form', {}, el('label', {}, `${label} `, input), el('button', { type: 'submit' }, action));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(input.value, input);
  });
  return form;
}

/** A group of radio buttons, `name` unique to the page; `change` gets the chosen value. */
export function radios(legend: string, name: string, options: Readonly<Record<string, string>>, chosen: string, change: (value: string) => void): HTMLFieldSetElement {
  const set = el('fieldset', {}, el('legend', {}, legend));
  for (const [value, label] of Object.entries(options)) {
    const input = el('input', { type: 'radio', name, value });
    input.checked = value === chosen;
    input.addEventListener('change', () => change(value));
    set.append(el('label', {}, input, ` ${label}`));
  }
  return set;
}
