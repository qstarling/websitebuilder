/**
 * Offered once signed in: the projects on this device that are in no account yet, to upload to this one. Each
 * upload has an Idempotency-Key made of the project and its revision, so trying again after a failure or a lost
 * answer never makes a second copy. "Not now" is remembered for this account on this device; the account menu
 * offers the dialog again.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { describeError } from './api/client';
import { ModalDialog } from './ModalDialog';
import type { PlatformContext } from './platform';
import { describeAge } from './projects';

type Outcome = 'uploading' | 'uploaded' | { error: string };

export function UploadLocalDialog(props: { platform: PlatformContext }): JSX.Element {
  const platform = props.platform;
  // The list as the dialog opened: uploaded projects stay listed, marked as done.
  const projects = platform.unlinked();
  const [chosen, setChosen] = createSignal(new Set(projects.map((meta) => meta.id)));
  const [outcomes, setOutcomes] = createSignal<Record<string, Outcome>>({});
  const [busy, setBusy] = createSignal(false);

  const setOutcome = (id: string, outcome: Outcome) => setOutcomes({ ...outcomes(), [id]: outcome });
  const pending = () => projects.filter((meta) => chosen().has(meta.id) && outcomes()[meta.id] !== 'uploaded');
  const finished = () => projects.some((meta) => outcomes()[meta.id] === 'uploaded') && pending().length === 0;

  function toggle(id: string, on: boolean) {
    const next = new Set(chosen());
    if (on) next.add(id);
    else next.delete(id);
    setChosen(next);
  }

  async function upload() {
    setBusy(true);
    for (const meta of pending()) {
      setOutcome(meta.id, 'uploading');
      try {
        await platform.sync()!.upload(meta.id);
        setOutcome(meta.id, 'uploaded');
      } catch (error) {
        setOutcome(meta.id, { error: describeError(error) });
      }
    }
    setBusy(false);
    platform.linkChanged();
    const failed = projects.filter((meta) => typeof outcomes()[meta.id] === 'object').length;
    platform.announce(failed === 0 ? 'Your projects are uploaded, and sync from now on.' : `${failed} project(s) could not be uploaded; try again.`, failed === 0 ? 'info' : 'error');
  }

  const describe = (id: string) => {
    const outcome = outcomes()[id];
    if (outcome === 'uploading') return 'Uploading…';
    if (outcome === 'uploaded') return 'Uploaded';
    return typeof outcome === 'object' ? `Not uploaded: ${outcome.error}` : '';
  };
  const count = () => pending().length;

  return (
    <ModalDialog title="Upload projects from this device" onClose={() => platform.setDialog(null)}>
      <p class="account-note">
        Projects you upload are kept in your account with their history, and sync from now on. Projects you leave stay
        on this device only.
      </p>
      <ul class="account-list">
        <For each={projects}>
          {(meta) => (
            <li class="account-row">
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  checked={chosen().has(meta.id)}
                  disabled={busy() || outcomes()[meta.id] === 'uploaded'}
                  onChange={(event) => toggle(meta.id, event.currentTarget.checked)}
                />
                {' '}{meta.name}
                <small> · edited {describeAge(meta.updatedAt)}</small>
              </label>
              <small role="status" classList={{ 'field-error': typeof outcomes()[meta.id] === 'object' }}>{describe(meta.id)}</small>
            </li>
          )}
        </For>
      </ul>
      <div class="modal-actions">
        <Show when={finished()} fallback={
          <>
            <button class="button ghost" disabled={busy()} onClick={() => platform.dismissUpload()}>Not now</button>
            <button class="button primary" disabled={busy() || count() === 0} onClick={() => void upload()}>
              {Object.values(outcomes()).some((o) => typeof o === 'object') ? 'Try again' : `Upload ${count()} ${count() === 1 ? 'project' : 'projects'}`}
            </button>
          </>
        }>
          <button class="button primary" onClick={() => platform.setDialog(null)}>Done</button>
        </Show>
      </div>
    </ModalDialog>
  );
}
