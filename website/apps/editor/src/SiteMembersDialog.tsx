/**
 * A site's members (platform.tsx loads it on demand): each with their role, the person's own marked "(you)". Owners
 * add members, change roles and remove them; editors may leave. A site keeps an owner, so its only owner cannot be
 * demoted or removed, which a note beside those controls says; and a change that takes the person's own say away
 * (demoting or removing themselves, or leaving) asks for a second press. Results are read out in the dialog's one
 * status region, as the rest of the editor is inert while it is open.
 */

import { For, Show, createSignal, type JSX } from 'solid-js';
import { isApiError, type ApiClient } from './api/client';
import { getSite, leaveSite, putMember, removeMember, type SiteDetail, type SiteMember, type SiteRole } from './api/site-members';
import type { AccountSite } from './account-hosting';
import { DeleteButton, FormError, createRunner, readForm } from './account-ui';
import { ModalDialog } from './ModalDialog';
import { latest } from './remote-list';
import { LEAVE_NOTE, SELF_CHANGE_NOTE, SOLE_OWNER_NOTE, canChange, cleanUsername, memberError } from './site-members-state';

const SOLE_OWNER_ID = 'members-sole-owner';
const SELF_CHANGE_ID = 'members-self-change';
const ROLES: Record<SiteRole, string> = { owner: 'Owner', editor: 'Editor' };
const article = (role: SiteRole) => (role === 'owner' ? 'an owner' : 'an editor');

/** The note a second press confirms, shown while it waits. */
function SelfChangeNote(props: { when: boolean; text?: string }): JSX.Element {
  return <Show when={props.when}><p class="account-note" id={SELF_CHANGE_ID}>{props.text ?? SELF_CHANGE_NOTE}</p></Show>;
}

/** A member as an owner sees them: their role to change, and Remove. */
function ManagedMember(props: {
  member: SiteMember;
  self: boolean;
  locked: boolean;
  setRole(role: SiteRole): void;
  remove(): void;
}): JSX.Element {
  const [removing, setRemoving] = createSignal(false);
  const [demoting, setDemoting] = createSignal(false);
  let select!: HTMLSelectElement;
  const name = () => props.member.username;
  const note = (waiting: boolean) => (props.locked ? SOLE_OWNER_ID : waiting && props.self ? SELF_CHANGE_ID : undefined);
  function changed() {
    const role = select.value as SiteRole;
    // Their own role is only ever owner here: choosing editor waits for a second press, and owner again calls it off.
    if (props.self) setDemoting(role === 'editor');
    else props.setRole(role);
  }
  function keep() {
    setDemoting(false);
    select.value = 'owner';
    select.focus();
  }
  return (
    <>
      <span class="account-row-buttons">
        <select
          ref={select}
          aria-label={`Role of ${name()}`}
          disabled={props.locked}
          aria-describedby={note(demoting())}
          onChange={changed}
        >
          <For each={Object.entries(ROLES)}>{([role, label]) => <option value={role} selected={props.member.role === role}>{label}</option>}</For>
        </select>
        <DeleteButton
          name={name()}
          verb="Remove"
          confirmVerb="Yes, remove"
          confirming={removing()}
          disabled={props.locked}
          describedBy={note(removing())}
          onClick={() => (removing() ? (setRemoving(false), props.remove()) : setRemoving(true))}
        />
      </span>
      <SelfChangeNote when={demoting() || (removing() && props.self)} />
      <Show when={demoting()}>
        <span class="account-row-buttons">
          <button class="button small" aria-describedby={SELF_CHANGE_ID} onClick={() => props.setRole('editor')}>Make me an editor</button>
          <button class="button small ghost" onClick={keep}>Keep me an owner</button>
        </span>
      </Show>
    </>
  );
}

export default function SiteMembersDialog(props: {
  api: ApiClient;
  site: AccountSite;
  /** The signed-in account's username. */
  me: string;
  onClose(): void;
  /** The person is no longer in the site: they left, or removed themselves. */
  onLeft(): void;
}): JSX.Element {
  const api = props.api;
  const site = props.site.name;
  const [detail, setDetail] = createSignal<SiteDetail | null>(null);
  const [status, setStatus] = createSignal('');
  const [leaving, setLeaving] = createSignal(false);
  /** The list's errors (reading, changing, removing), and the add form's apart, beside its field. */
  const rows = createRunner(memberError);
  let typed = '';
  const adding = createRunner((cause) => memberError(cause, typed));
  let list!: HTMLUListElement;
  let input: HTMLInputElement | undefined;

  /** Reads the members; a read answered after a later one is dropped, so it cannot put back what changed since. */
  const read = latest(() => getSite(api, site));
  const load = () => read().then((shown) => shown && setDetail(shown)).catch((cause: unknown) => rows.setError(memberError(cause)));
  void load();
  const owner = () => detail()?.role === 'owner';

  /**
   * Runs a change, reads the members again whether it worked or not, and says how it went; whether it worked. A read
   * that fails says so apart, without taking back the change.
   */
  async function change(task: () => Promise<unknown>, done: string, runner = rows): Promise<boolean> {
    setStatus('');
    const ok = await runner.run(task);
    await load();
    if (ok) setStatus(done);
    return ok;
  }

  async function setRole(username: string, role: SiteRole) {
    const self = username === props.me;
    if (!(await change(() => putMember(api, site, username, role), `${self ? 'You are' : `${username} is`} now ${article(role)} of ${site}.`))) return;
    // Demoted, the person sees the site as an editor does: the list itself takes the focus their select had.
    if (self) list.focus();
    else list.querySelector<HTMLElement>(`[data-member="${CSS.escape(username)}"] select`)?.focus();
  }

  async function remove(username: string) {
    if (username === props.me) return leave(() => removeMember(api, site, username));
    // Not found while the site still reads: another owner removed them first.
    const removed = () => removeMember(api, site, username).catch(async (cause: unknown) => {
      if (!isApiError(cause, 'not-found')) throw cause;
      await getSite(api, site);
    });
    if (await change(removed, `Removed ${username} from ${site}.`)) input?.focus();
  }

  async function leave(task = () => leaveSite(api, site)) {
    setStatus('');
    if (await rows.run(task)) props.onLeft();
  }

  function add(event: SubmitEvent) {
    const form = event.currentTarget as HTMLFormElement;
    const field = readForm(event);
    if (adding.busy()) return;
    const username = (typed = cleanUsername(field('username')));
    // The person's own role changes in the list, where giving up their say waits for a second press.
    if (username === props.me) {
      adding.setError('Change your own role in the list above.');
      return;
    }
    const role = field('role') as SiteRole;
    void change(() => putMember(api, site, username, role), `${username} is now ${article(role)} of ${site}.`, adding)
      .then((ok) => { if (ok) form.reset(); });
  }

  return (
    <ModalDialog title={`Members of ${site}`} onClose={() => props.onClose()} class="members-dialog">
      <p class="account-note">
        Owners manage the site: its members, domains and what is live. Editors work on its projects and deploy previews.
      </p>
      <p class="account-note" role="status">{status()}</p>
      <FormError error={rows.error()} />
      <Show when={detail()} fallback={<Show when={!rows.error()}><p class="account-note">Reading the members…</p></Show>}>
        {(shown) => (
          <>
            <ul class="account-list" aria-label="Members" tabIndex={-1} ref={list}>
              <For each={shown().members}>
                {(member) => (
                  <li class="account-row member-row" data-member={member.username}>
                    <span>
                      <strong>{member.username}</strong>
                      {member.username === props.me ? ' (you)' : ''}
                      <Show when={!owner()}><small> · {ROLES[member.role].toLowerCase()}</small></Show>
                    </span>
                    <Show when={owner()}>
                      <ManagedMember
                        member={member}
                        self={member.username === props.me}
                        locked={!canChange(member, shown().members)}
                        setRole={(role) => void setRole(member.username, role)}
                        remove={() => void remove(member.username)}
                      />
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <Show when={owner()} fallback={
              <div class="modal-actions">
                <SelfChangeNote when={leaving()} text={LEAVE_NOTE} />
                <DeleteButton
                  name={site}
                  verb="Leave site"
                  confirmVerb="Yes, leave"
                  confirming={leaving()}
                  describedBy={leaving() ? SELF_CHANGE_ID : undefined}
                  onClick={() => (leaving() ? void leave() : setLeaving(true))}
                />
              </div>
            }>
              <Show when={shown().members.filter((member) => member.role === 'owner').length === 1}>
                <p class="account-note" id={SOLE_OWNER_ID}>{SOLE_OWNER_NOTE}</p>
              </Show>
              <form class="account-inline-form" onSubmit={add}>
                <label>Username
                  <input
                    ref={input}
                    name="username"
                    required
                    autocomplete="off"
                    aria-describedby={adding.error() ? 'member-error' : undefined}
                    aria-invalid={adding.error() !== null}
                  />
                </label>
                {/* Named outright: a label around a select would take its chosen option into the name. */}
                <label>Role
                  <select name="role" aria-label="Role">
                    <option value="editor">Editor</option>
                    <option value="owner">Owner</option>
                  </select>
                </label>
                <button type="submit" class="button small primary">{adding.busy() ? 'Adding…' : 'Add member'}</button>
              </form>
              <FormError error={adding.error()} id="member-error" />
            </Show>
          </>
        )}
      </Show>
    </ModalDialog>
  );
}
