/**
 * Earlier versions of a project kept on this device only (local-safety.ts), newest first. Any of them can be restored,
 * as one edit that Undo takes back, or opened as a separate project. A project linked to an account has the account's
 * history (HistoryPanel.tsx) instead.
 */

import { For, Show, createEffect, createSignal, onCleanup, type JSX } from 'solid-js';
import { parseDocument, type SiteDocument } from '@portfolio-blog/document';
import { HistoryButtons, HistoryRow, copyName, when } from './history-format';
import type { LocalSafety } from './local-safety';
import type { VersionInfo } from './local-versions';
import { ModalDialog } from './ModalDialog';
import type { ProjectMeta } from './projects';

export default function LocalHistoryDialog(props: {
  /** Undefined while it loads; null where this browser keeps no versions. */
  safety: LocalSafety | null | undefined;
  project: ProjectMeta;
  /** Shows `doc` in place of the open document; false when it was refused. */
  restore(doc: SiteDocument): boolean;
  /** Saves `doc` as a new project and opens it; false when it could not be saved. */
  openCopy(name: string, doc: SiteDocument): boolean;
  announce(message: string): void;
  onClose(): void;
}): JSX.Element {
  const [versions, setVersions] = createSignal<VersionInfo[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Another project opening (from another tab, or the account) lists its own versions, never the last one's.
  createEffect(() => {
    const { id } = props.project;
    setVersions([]);
    props.safety?.versions(id).then((list) => props.project.id === id && setVersions(list), () => setError('The earlier versions could not be read.'));
  });
  let open = true;
  onCleanup(() => { open = false; });

  /** The version's document, or null (saying why) when it cannot be read. */
  async function read(version: VersionInfo): Promise<SiteDocument | null> {
    setBusy(true);
    try {
      const json = await props.safety!.versionText(version.key);
      const doc = json === null ? null : parseDocument(json);
      if (!doc) setError('That version could not be read: it is missing or damaged.');
      return doc;
    } catch {
      setError('That version could not be read: the browser’s storage is unavailable.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Reads the version, and hands it to `use`; closes and says `done` when `use` took it, else says `refused`. Nothing
   * happens when the dialog closed, or another project opened, while it was read.
   */
  async function act(version: VersionInfo, use: (doc: SiteDocument) => boolean, done: string, refused: string) {
    const { id } = props.project;
    const doc = await read(version);
    if (!doc || !open || props.project.id !== id) return;
    if (!use(doc)) {
      setError(refused);
      return;
    }
    props.onClose();
    props.announce(done);
  }

  const restore = (version: VersionInfo) => act(
    version,
    props.restore,
    `Restored the version from ${when(version.savedAt)}. Undo puts back what was there before.`,
    'That version could not be restored: it is not a document this editor can open.',
  );
  const openCopy = (version: VersionInfo) => act(
    version,
    (doc) => props.openCopy(copyName(props.project.name, version.savedAt), doc),
    `Opened the version from ${when(version.savedAt)} as a separate project.`,
    'The copy could not be saved: the browser’s storage is full or unavailable.',
  );

  return (
    <ModalDialog title={`Earlier versions of ${props.project.name}`} onClose={props.onClose} class="history-dialog">
      <Show when={error()}>{(message) => <p class="import-error" role="alert">{message()}</p>}</Show>
      <Show when={props.safety !== undefined} fallback={<p class="account-note">Loading earlier versions…</p>}>
        <Show when={props.safety} fallback={<p class="account-note">Earlier versions are not kept in this browser: it does not let the editor store them.</p>}>
          {(safety) => (
            <>
              <Show when={safety().paused()}>
                <p class="import-warning">Earlier versions are not being kept: the browser’s storage is full.</p>
              </Show>
              <Show when={versions().length > 0} fallback={<p class="account-note">No earlier versions yet. One is kept every 10 minutes while you edit, and before the document is replaced.</p>}>
                <ul class="account-list history-list" aria-busy={busy()}>
                  <For each={versions()}>
                    {(version) => (
                      <HistoryRow label="Saved" at={version.savedAt}>
                        <HistoryButtons at={version.savedAt} busy={busy()} restore={() => void restore(version)} openCopy={() => void openCopy(version)} />
                      </HistoryRow>
                    )}
                  </For>
                </ul>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </ModalDialog>
  );
}
