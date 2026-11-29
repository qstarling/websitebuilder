/** The Import dialog: paste a document to replace the open one, or to open as a new project. Its state is `import-export.ts`. */

import { Show, type Accessor } from 'solid-js';
import type { SiteDocument } from '@portfolio-blog/document';
import type { ImportState } from './import-export';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function ImportDialog(props: { state: ImportState; document: Accessor<SiteDocument> }) {
  const state = props.state;
  return (
    <Show when={state.isOpen()}>
      <div class="modal-backdrop" onMouseDown={state.close}>
        <div class="modal" role="dialog" aria-label="Import document" onMouseDown={(event) => event.stopPropagation()}>
          <div class="modal-heading"><h2>Import document</h2><button class="icon-button" aria-label="Close" onClick={state.close}>×</button></div>
          <textarea
            value={state.json()}
            onInput={(event) => state.setJson(event.currentTarget.value)}
            placeholder="Paste a validated portfolio document JSON..."
          />
          <Show when={state.error()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
          <Show when={state.confirming()}>
            <p class="import-warning" role="alert">
              This replaces the current document ({count(Object.keys(props.document().pages).length, 'page', 'pages')}, {count(Object.keys(props.document().nodes).length, 'element', 'elements')}). You can get it back with Undo.
            </p>
          </Show>
          <div class="modal-actions">
            <button class="button ghost" onClick={state.close}>Cancel</button>
            <button class="button ghost" onClick={state.importAsProject}>Import as new project</button>
            <button class="button primary" classList={{ confirm: state.confirming() }} onClick={state.importDocument}>
              {state.confirming() ? 'Replace document' : 'Import'}
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
