/**
 * Panels whose code loads the first time they are shown, so it stays out of the editor's first chunk. A signal
 * filled by the import rather than `lazy` and `Suspense`, which would add their own code to that chunk.
 */

import { Show, createSignal, untrack, type Accessor, type JSX } from 'solid-js';
import { PanelBoundary } from './crash';

export type Loaded<T> = T | 'loading' | 'failed';

/**
 * An accessor that starts `load` the first time it is read and reads `'loading'` until the module arrives, then
 * what `load` resolved to, or `'failed'` (logged, naming `what`) if the import failed.
 */
export function onDemand<T>(load: () => Promise<T>, what: string): Accessor<Loaded<T>> {
  const [state, setState] = createSignal<Loaded<T> | null>(null);
  return () => {
    const current = state();
    if (current !== null) return current;
    setState('loading');
    load().then(
      (value) => setState(() => value),
      (error: unknown) => {
        console.error(`${what} did not load.`, error);
        setState('failed');
      },
    );
    return 'loading';
  };
}

/**
 * Shows `component` once it has loaded, and until then a note saying it is loading (or could not load), naming
 * it as `what` ("theme editor"). Keyed, so the panel replaces the note when its chunk arrives. A render error in the
 * panel is caught there, so the rest of the editor goes on working.
 */
export function OnDemandPanel<P>(props: {
  component: Accessor<Loaded<(props: P) => JSX.Element>>;
  props: P;
  what: string;
}): JSX.Element {
  return (
    <Show when={props.component()} keyed>
      {(loaded) => {
        if (typeof loaded === 'function') return <PanelBoundary name={props.what}>{untrack(() => loaded(props.props))}</PanelBoundary>;
        return (
          <div class="property-section">
            <p class="layout-note">{loaded === 'failed' ? `The ${props.what} could not load. Reload the page to try again.` : `Loading the ${props.what}…`}</p>
          </div>
        );
      }}
    </Show>
  );
}
