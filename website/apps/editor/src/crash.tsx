/**
 * What the editor does when its own code fails, so a bug costs a panel rather than the work:
 *
 * - A render error in a panel (the canvas, the properties, a lazily loaded section) replaces that panel with a
 *   message offering to try again, export the project as JSON, or reload. One in the editor as a whole replaces
 *   the editor with the same message rather than a blank page.
 * - An error outside rendering (an event handler, a promise nobody waited for) shows a notice and the editor carries on.
 */

import { ErrorBoundary, Show, createRenderEffect, createSignal, type JSX } from 'solid-js';
import { exportDocument } from './import-export';
import type { Notices } from './notices';
import { ProjectStore } from './projects';
import { openStorage } from './saving';

/**
 * What the crash screens need from the editor, set once it has a project open: exporting the open project as JSON,
 * and whether the tab holds edits that are not in storage. Kept for the page's life, even once the editor is torn
 * down by a crash: its document is then the only copy of edits a full storage or a save conflict kept from being
 * saved, and Reload must not drop them unasked.
 */
export interface CrashState {
  exportProject(): void;
  unsaved(): boolean;
}

let state: CrashState | null = null;
let exportProject: (() => void) | null = null;

export function setCrashState(next: CrashState): void {
  state = next;
  exportProject = next.exportProject;
}

/**
 * Exports the open project: as the editor holds it when it got that far, or else as last saved (the project opened
 * last, or the one edited last). Returns false when there is nothing to export.
 */
function exportForRescue(): boolean {
  if (exportProject !== null) {
    exportProject();
    return true;
  }
  const store = new ProjectStore(openStorage().storage);
  const meta = store.get(store.lastOpened() ?? '') ?? store.list()[0];
  const doc = meta ? store.load(meta.id) : null;
  if (!meta || !doc) return false;
  exportDocument(doc, meta.name);
  return true;
}

/** The error's message, for people: an Error's own message, or what was thrown. */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'an unknown error';
}

/**
 * In development only, panels can be made to fail, so the browser tests can see what a failing panel does:
 * `globalThis.__pbFail` (a list of panel names) makes those panels throw as they render, and
 * `globalThis.__pbFailNow(names)` makes them throw at once, when already shown. Production builds drop this, as
 * `import.meta.env.DEV` is false there.
 */
const [failingNow, setFailingNow] = createSignal<readonly string[]>([]);
if (import.meta.env.DEV) (globalThis as { __pbFailNow?: (panels: readonly string[]) => void }).__pbFailNow = setFailingNow;

function failIfAsked(panel: string): void {
  if (!import.meta.env.DEV) return;
  const failing = (globalThis as { __pbFail?: unknown }).__pbFail;
  if ((Array.isArray(failing) && failing.includes(panel)) || failingNow().includes(panel)) {
    throw new Error(`The ${panel} failed on purpose.`);
  }
}

/** Calls failIfAsked as it renders, and again whenever `__pbFailNow` names it: inside the boundary either way. */
function FailIfAsked(props: { panel: string }): JSX.Element {
  if (import.meta.env.DEV) createRenderEffect(() => failIfAsked(props.panel));
  return null;
}

function CrashActions(props: { reset?: () => void }): JSX.Element {
  const [exported, setExported] = createSignal<boolean | null>(null);
  /** Set while Reload waits for an answer, because the tab holds edits that are not saved. */
  const [asking, setAsking] = createSignal(false);
  /** Whether the copy offered while asking has been exported. */
  const [copied, setCopied] = createSignal(false);
  const reload = () => window.location.reload();
  return (
    <div class="crash-actions">
      <Show when={props.reset}>{(reset) => <button class="button small" onClick={() => reset()()}>Try again</button>}</Show>
      <button class="button small" onClick={() => setExported(exportForRescue())}>Export this project as JSON</button>
      <button class="button small" onClick={() => (state?.unsaved() ? setAsking(true) : reload())}>Reload</button>
      <Show when={exported() === false}><p>There is no saved project to export.</p></Show>
      <Show when={asking()}>
        {/* Export does not reload by itself: a reload would end the download it just started. */}
        <div class="crash-confirm" role="alertdialog" aria-label="Unsaved changes">
          <Show
            when={!copied()}
            fallback={<p>A copy is downloading. Reload once it has finished.</p>}
          >
            <p>Your latest changes are only in this tab, and reloading loses them. Export them first?</p>
            <button class="button small" onClick={() => setCopied(exportForRescue())}>Export them</button>
          </Show>
          <button class="button small" onClick={reload}>{copied() ? 'Reload now' : 'Reload without them'}</button>
          <button class="button small" onClick={() => { setAsking(false); setCopied(false); }}>Cancel</button>
        </div>
      </Show>
    </div>
  );
}

/** Shows `children`, or, if they throw while rendering, a message about `name` ("canvas") and what to do. */
export function PanelBoundary(props: { name: string; children: JSX.Element }): JSX.Element {
  return (
    <ErrorBoundary
      fallback={(error: unknown, reset) => {
        console.error(`The ${props.name} failed.`, error);
        return (
          <div class="panel-crash" role="alert">
            <p><strong>The {props.name} stopped working</strong> because of an error: {describe(error)}</p>
            <p>The rest of the editor still works, and your changes are kept. Try again, or export a copy first.</p>
            <CrashActions reset={reset} />
          </div>
        );
      }}
    >
      <FailIfAsked panel={props.name} />
      {props.children}
    </ErrorBoundary>
  );
}

/** The editor as a whole: if it fails to render, a page saying so instead of a blank one. */
export function AppBoundary(props: { children: JSX.Element }): JSX.Element {
  return (
    <ErrorBoundary
      fallback={(error: unknown) => {
        console.error('The editor failed.', error);
        return (
          <main class="app-crash" role="alert">
            <h1>The editor stopped because of an error</h1>
            <p>{describe(error)}</p>
            <p>What was saved before it stopped is still in this browser. Export a copy of the project, then reload.</p>
            <CrashActions />
          </main>
        );
      }}
    >
      <FailIfAsked panel="editor" />
      {props.children}
    </ErrorBoundary>
  );
}

/** Errors the browser reports that are not failures: the ResizeObserver loop notice is about timing only. */
const BENIGN = /ResizeObserver loop/;

/**
 * Shows a notice for errors nothing else caught: uncaught exceptions (event handlers, timers) and rejected
 * promises nobody handled. Returns a function that removes the handlers.
 */
export function reportUncaughtErrors(notices: Notices): () => void {
  const report = (error: unknown) => {
    const message = describe(error);
    if (BENIGN.test(message)) return;
    notices.show({
      tone: 'error',
      message: `Something went wrong: ${message}. Your changes are kept; if the editor misbehaves, export a copy and reload.`,
      action: { label: 'Export as JSON', run: () => void exportForRescue() },
    });
  };
  const onError = (event: ErrorEvent) => report(event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) => report(event.reason);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
