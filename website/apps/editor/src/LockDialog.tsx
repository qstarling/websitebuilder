/**
 * Making and editing a locked block (loaded on demand, with the puzzle code). A new block gets its public text, a game
 * and mode, a line recorded on the published page's own board (`@portfolio-blog/puzzle-runtime/puzzle`), an optional
 * passphrase and its Markdown; Lock derives the key and seals it. An existing block opens only by replaying its
 * solution on that board, or from a solution backup, and is sealed again with a fresh salt and IV. The content, the
 * line and the passphrase live in this dialog's signals while it is open and nowhere else (lock-state.ts).
 */

import { For, Show, createEffect, createSignal, createUniqueId, on, onCleanup, onMount, type JSX } from 'solid-js';
import type { Node, SiteDocument } from '@portfolio-blog/document';
import { ITERATIONS, checkHeader, loadRules, type Game, type LockEnvelope, type Mode } from '@portfolio-blog/puzzle-lock';
import { LinePlayer, Puzzle, addStyles } from '@portfolio-blog/puzzle-runtime/puzzle';
import { renderMarkdown } from '@portfolio-blog/renderer';
import { downloadBlob } from './import-export';
import { GAME_NAMES, backupFile, contentProblem, lockSummary, openLock, passphraseStrength, readBackup, sealLock, solutionProblem, teaserLeak, type Solution } from './lock-state';
import { ModalDialog } from './ModalDialog';
import './lock-dialog.css';

/** What the dialog needs from the editor. */
export interface LockHost {
  document(): SiteDocument;
  /** Applies an edit; false when it was refused (the status says why). */
  commit(next: SiteDocument): boolean;
}

export interface LockDialogProps extends LockHost {
  /** The locked block to edit, or the new block to add: its id (which its lock is bound to) and how to add it. */
  target: { nodeId: string } | { newId: string; add(properties: Record<string, unknown>): boolean };
  onClose(): void;
}

/** Said where a lock is made or opened. */
const GATE_NOTE = 'Moves alone are a gate, not secrecy: anyone who knows or guesses the line (and, in hidden-start mode, the position) can read this, and a computer can try lines quickly. For secrecy, add a passphrase and share it some other way. Locking again does not re-lock earlier versions in the project’s history.';

const MODES: Record<Mode, string> = {
  recall: 'Recall: visitors replay a line from a start position shown on the page',
  'hidden-start': 'Hidden start: visitors set up a secret position, then play from it',
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const lockOf = (node: Node | undefined) => node?.properties?.lock as LockEnvelope | undefined;

/** The Properties panel's section for a selected locked block: what its lock is, and opening it to edit. */
export function LockSection(props: { host: LockHost; node: Node }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="property-section">
      <h3>Locked content</h3>
      <p class="layout-note">{lockOf(props.node) ? lockSummary(lockOf(props.node)!) : 'It has no lock.'} Its label, prompt and teaser (below) are public; the content opens only by replaying the solution.</p>
      <button class="button small" onClick={() => setOpen(true)}>Unlock to edit</button>
      <Show when={open()}>
        <LockDialog {...props.host} target={{ nodeId: props.node.id }} onClose={() => setOpen(false)} />
      </Show>
    </div>
  );
}

export default function LockDialog(props: LockDialogProps): JSX.Element {
  addStyles();
  const target = props.target;
  const node = 'nodeId' in target ? props.document().nodes[target.nodeId] : undefined;
  const [opened, setOpened] = createSignal<{ markdown: string; solution: Solution } | null>(null);
  const [dirty, setDirty] = createSignal(false);
  // Leaving the page with unlocked text would lose it: it is saved nowhere until it is locked again.
  const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty() || opened()) event.preventDefault(); };
  window.addEventListener('beforeunload', beforeUnload);
  onCleanup(() => window.removeEventListener('beforeunload', beforeUnload));

  function save(id: string, envelope: LockEnvelope): boolean {
    const doc = props.document();
    const current = doc.nodes[id];
    return current !== undefined && props.commit({ ...doc, nodes: { ...doc.nodes, [id]: { ...current, properties: { ...current.properties, lock: envelope } } } });
  }

  return (
    <ModalDialog title={node ? 'Edit locked content' : 'Add locked content'} class="lock-dialog" onClose={props.onClose}>
      <p class="lock-warning">{GATE_NOTE}</p>
      <Show when={'newId' in target ? target : null} fallback={
        <Show when={node && lockOf(node)} fallback={<p class="layout-note">This block has no lock to open.</p>}>
          {(envelope) => (
            <Show when={opened()} keyed fallback={<UnlockStep lock={envelope()} blockId={node!.id} onOpened={setOpened} />}>
              {(open) => (
                <LockForm
                  blockId={node!.id}
                  label={String(node!.properties?.label ?? '')}
                  initial={{ ...open, iterations: envelope().kdf.iter }}
                  dirty={setDirty}
                  onLocked={(sealed) => save(node!.id, sealed)}
                  onClose={props.onClose}
                />
              )}
            </Show>
          )}
        </Show>
      }>
        {(adding) => (
          <LockForm
            blockId={adding().newId}
            create
            dirty={setDirty}
            onLocked={(sealed, text) => adding().add({ ...text, lock: sealed })}
            onClose={props.onClose}
          />
        )}
      </Show>
    </ModalDialog>
  );
}

/** Opening an existing lock: replaying its solution on the board, or loading a solution backup. */
function UnlockStep(props: { lock: LockEnvelope; blockId: string; onOpened(result: { markdown: string; solution: Solution }): void }) {
  const [puzzle, setPuzzle] = createSignal<Puzzle | null>(null);
  const [problem, setProblem] = createSignal('');
  const [backup, setBackup] = createSignal('');
  const passphraseId = createUniqueId();
  let passphrase: HTMLInputElement | undefined;
  onMount(async () => {
    try {
      checkHeader(props.lock);
      const rules = await loadRules(props.lock.game);
      setPuzzle(new Puzzle({ lock: props.lock, blockId: props.blockId, rules, open: async (attempt) => props.onOpened(await openLock(props.lock, attempt)) }));
    } catch (error) {
      setProblem(`This lock cannot be opened here: ${message(error)}`);
    }
  });

  function useBackup() {
    const current = puzzle();
    if (!current) return;
    try {
      const attempt = readBackup(backup(), props.blockId, props.lock);
      void current.submit({ ...attempt, ...(passphrase ? { passphrase: passphrase.value } : {}) });
    } catch (error) {
      current.say(message(error));
    }
  }

  return (
    <section class="lock-unlock" aria-label="Unlock to edit">
      <p>{lockSummary(props.lock)} To edit it, unlock it the way a visitor does: {props.lock.mode === 'hidden-start' ? 'set up the position, then play' : 'play'} the line{props.lock.secret === 'passphrase' ? ' and enter the passphrase' : ''}.</p>
      <Show when={puzzle()} fallback={<p class="layout-note">{problem() || 'Loading the board…'}</p>}>
        {(loaded) => <div class="lock-board">{loaded().element}{loaded().status}</div>}
      </Show>
      <fieldset class="lock-backup" disabled={!puzzle()}>
        <legend>Or use a solution backup</legend>
        <label>Solution backup file
          <input type="file" accept=".json,application/json" onChange={async (event) => setBackup(await event.currentTarget.files?.[0]?.text() ?? '')} />
        </label>
        <Show when={props.lock.secret === 'passphrase'}>
          <label for={passphraseId}>Passphrase <small>Backups do not keep it</small></label>
          <input id={passphraseId} type="password" autocomplete="off" ref={passphrase} />
        </Show>
        <button type="button" class="button small" disabled={backup() === ''} onClick={useBackup}>Unlock with the backup</button>
      </fieldset>
    </section>
  );
}

/** The block's public text, as stored in its properties. */
interface PublicText {
  label: string;
  prompt: string;
  teaser: string;
}

/**
 * The lock: for a new block its public text too, then the game, the line, the passphrase, the strength and the
 * content. Editing starts from the opened solution, which is kept unless a new one is recorded.
 */
function LockForm(props: {
  blockId: string;
  create?: boolean;
  /** An existing block's label, for the backup file's name. */
  label?: string;
  initial?: { markdown: string; solution: Solution; iterations: number };
  dirty(dirty: boolean): void;
  /** Stores the sealed lock; false when it was refused. */
  onLocked(envelope: LockEnvelope, text: PublicText): boolean;
  onClose(): void;
}) {
  const kept = props.initial?.solution;
  const [text, setText] = createSignal<PublicText>({ label: '', prompt: '', teaser: '' });
  const [game, setGame] = createSignal<Game>(kept?.game ?? 'chess');
  const [mode, setMode] = createSignal<Mode>(kept?.mode ?? 'recall');
  const [keep, setKeep] = createSignal(kept !== undefined);
  const [player, setPlayer] = createSignal<LinePlayer | null>(null);
  /** Bumped by the player on every move, so what reads it follows. */
  const [played, setPlayed] = createSignal(0);
  const [lineStatus, setLineStatus] = createSignal('');
  const [passphrase, setPassphrase] = createSignal(kept?.passphrase ?? '');
  const [showPassphrase, setShowPassphrase] = createSignal(false);
  const [markdown, setMarkdown] = createSignal(props.initial?.markdown ?? '');
  const [iterations, setIterations] = createSignal(props.initial?.iterations ?? ITERATIONS.default);
  const [busy, setBusy] = createSignal(false);
  const [note, setNote] = createSignal('');
  const name = createUniqueId();

  createEffect(on([game, mode, keep], async ([g, m, keeping]) => {
    setPlayer(null);
    if (keeping) return;
    const rules = await loadRules(g);
    if (g !== game() || m !== mode() || keep()) return;
    const recall = m === 'recall';
    setLineStatus('');
    setPlayer(new LinePlayer({
      game: g,
      rules,
      start: recall ? rules.initial : '',
      setup: true,
      text: {
        setup: recall
          ? 'Set up the start position visitors see, choose the side to move, then start playing.'
          : 'Set up the secret position visitors must set up themselves (it is not stored), choose the side to move, then start playing.',
        play: 'Play the line, both sides: every move is part of the key.',
        started: 'Position set up. Play the line.',
        next: '',
      },
      say: setLineStatus,
      changed: () => setPlayed((n) => n + 1),
    }));
  }));

  /** The solution to lock with: the kept one, or the line on the board once play has started. */
  const solution = (): Solution | null => {
    played();
    const secret = passphrase() === '' ? {} : { passphrase: passphrase() };
    if (keep() && kept) return { game: kept.game, mode: kept.mode, start: kept.start, moves: kept.moves, ...secret };
    const line = player();
    return line?.playing ? { game: game(), mode: mode(), start: line.start, moves: [...line.moves], ...secret } : null;
  };
  const strength = () => passphraseStrength(passphrase());
  const leak = () => (props.create ? teaserLeak(text().teaser, markdown()) : null);
  const iterationChoices = () => [...new Set([ITERATIONS.default, ITERATIONS.strong, props.initial?.iterations ?? ITERATIONS.default])];
  const edit = (key: keyof PublicText) => (event: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => setText({ ...text(), [key]: event.currentTarget.value });

  function downloadBackup() {
    const current = solution();
    if (!current) return setNote('Play the line first: the backup holds it.');
    const file = backupFile(props.blockId, props.label ?? text().label, current);
    downloadBlob(new Blob([file.text], { type: 'application/json' }), file.name);
    setNote(`Downloaded ${file.name}. Keep it somewhere safe: it unlocks this block for anyone who has it (and the passphrase, if there is one).`);
  }

  async function lockIt() {
    if (busy()) return;
    const current = solution();
    const problem = (props.create && text().label.trim() === '' ? 'Give the block a label: it is its name on the page and for screen readers.' : null)
      ?? solutionProblem(current) ?? contentProblem(markdown());
    if (problem) return setNote(problem);
    setBusy(true);
    setNote('Locking: deriving the key from the line…');
    try {
      const envelope = await sealLock(props.blockId, current!, markdown(), iterations());
      if (!props.onLocked(envelope, { ...text(), label: text().label.trim() })) return setNote('Not locked: the edit was refused. The status bar says why.');
      props.dirty(false);
      props.onClose();
    } catch (error) {
      setNote(`Not locked: ${message(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="lock-form">
      <Show when={props.create}>
        <section>
          <h3>Public text</h3>
          <label>Label <small>The block’s name, on the page and for screen readers</small>
            <input name="lock-label" required maxlength={120} value={text().label} onInput={edit('label')} />
          </label>
          <label>Prompt <small>The clue visitors see, such as “Replay the first moves of our 2019 game”</small>
            <input name="lock-prompt" maxlength={300} value={text().prompt} onInput={edit('prompt')} />
          </label>
          <label>Teaser <small>Shown while it is locked; search engines may read it</small>
            <textarea name="lock-teaser" rows={2} maxlength={1000} value={text().teaser} onInput={edit('teaser')} />
          </label>
        </section>
      </Show>

      <section>
        <h3>Solution</h3>
        <Show when={!keep()} fallback={
          <p>{lockSummary({ game: game(), mode: mode(), plies: kept!.moves.length, secret: 'none' })} <button type="button" class="button small ghost" onClick={() => setKeep(false)}>Record a new solution</button></p>
        }>
          <label for={`${name}-game`}>Game</label>
          <select id={`${name}-game`} name="lock-game" value={game()} onChange={(event) => setGame(event.currentTarget.value as Game)}>
            <For each={Object.entries(GAME_NAMES)}>{([value, label]) => <option value={value}>{label}</option>}</For>
          </select>
          <fieldset>
            <legend>Mode</legend>
            <For each={Object.entries(MODES) as [Mode, string][]}>
              {([value, label]) => (
                <label class="checkbox"><input type="radio" name={`${name}-mode`} value={value} checked={mode() === value} onChange={() => setMode(value)} /> {label}</label>
              )}
            </For>
          </fieldset>
          <Show when={player()} fallback={<p class="layout-note">Loading the board…</p>}>
            {(line) => <div class="lock-board">{line().element}<p class="pb-lock-status" role="status">{lineStatus()}</p></div>}
          </Show>
        </Show>
      </section>

      <section>
        <h3>Passphrase <small>Optional</small></h3>
        <label>Passphrase <small>Mixed into the key: visitors need it as well as the line</small>
          <input name="lock-passphrase" type={showPassphrase() ? 'text' : 'password'} autocomplete="new-password" value={passphrase()} aria-describedby={`${name}-strength`} onInput={(event) => setPassphrase(event.currentTarget.value)} />
        </label>
        <p id={`${name}-strength`} class="lock-strength" data-strength={strength().strength}>{strength().hint}</p>
        <label class="checkbox"><input type="checkbox" checked={showPassphrase()} onChange={(event) => setShowPassphrase(event.currentTarget.checked)} /> Show the passphrase</label>
      </section>

      <section>
        <h3>Content <small>Markdown, text only</small></h3>
        <label>Locked content
          <textarea name="lock-content" rows={8} value={markdown()} onInput={(event) => { setMarkdown(event.currentTarget.value); props.dirty(true); }} />
        </label>
        <Show when={leak()}>{(warning) => <p class="lock-strength" data-strength="weak">{warning()}</p>}</Show>
        <h4 id={`${name}-preview`}>Preview</h4>
        {/* The renderer escapes every piece of the text and checks every link; images are left out. */}
        <div class="lock-preview" role="region" aria-labelledby={`${name}-preview`} innerHTML={renderMarkdown(markdown(), { basePath: '', warn() {}, textOnly: true })} />
      </section>

      <section>
        <label for={`${name}-iterations`}>Key strength <small>More rounds make each guess slower, for visitors too</small></label>
        <select id={`${name}-iterations`} name="lock-iterations" value={iterations()} onChange={(event) => setIterations(Number(event.currentTarget.value))}>
          <For each={iterationChoices()}>
            {(count) => <option value={count}>{count === ITERATIONS.strong ? 'Strong' : count === ITERATIONS.default ? 'Standard' : 'As locked'}: {count.toLocaleString('en')} rounds{count === ITERATIONS.strong ? ', slower to open' : ''}</option>}
          </For>
        </select>
      </section>

      <Show when={busy()}><progress class="lock-progress" aria-label="Locking" /></Show>
      <p class="lock-note" role="status">{note()}</p>
      <div class="modal-actions">
        <button type="button" class="button" disabled={busy()} onClick={downloadBackup}>Download solution backup</button>
        <button type="button" class="button primary" disabled={busy()} onClick={() => void lockIt()}>{props.create ? 'Lock' : 'Lock again'}</button>
      </div>
      <p class="layout-note">The backup is a file on this device with the line but not the passphrase or the content; it is never uploaded. Download it before locking: once locked, only replaying the line opens the block again.</p>
    </div>
  );
}
