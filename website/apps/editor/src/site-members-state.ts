/** What the members dialog (SiteMembersDialog.tsx) allows and says: a site keeps an owner, in pb-api's words. */

import { describeError, isApiError } from './api/client';
import type { SiteMember } from './api/site-members';

export const SOLE_OWNER_NOTE = 'A site needs an owner; make someone else owner first.';

/** Said before a change that takes the person's own say over the site away, which a second press confirms. */
export const SELF_CHANGE_NOTE = 'You will no longer manage this site.';

/** Said before an editor leaves, which a second press confirms: their own projects stay theirs. */
export const LEAVE_NOTE = 'You will no longer see the projects others keep in this site.';

/** Whether `member`'s role can change, or they can leave or be removed: not while they are the site's only owner. */
export function canChange(member: SiteMember, members: readonly SiteMember[]): boolean {
  return member.role !== 'owner' || members.filter((each) => each.role === 'owner').length > 1;
}

/** A typed username as pb-api keeps them: lowercase. */
export function cleanUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Said for the site's own 404: the person was taken out of it, or it was deleted. */
export const SITE_GONE = 'This site is no longer available to you.';

/**
 * What a failed read of or change to the members says; `username` is the one being added, for pb-api's
 * `unknown-user`. pb-api's limit on these changes is per hour, which the client's general "wait a minute" would
 * misstate.
 */
export function memberError(error: unknown, username?: string): string {
  if (isApiError(error, 'unknown-user')) return `There is no account named ${username}.`;
  if (isApiError(error, 'not-found')) return SITE_GONE;
  if (isApiError(error, 'last-owner')) return SOLE_OWNER_NOTE;
  if (isApiError(error, 'rate-limited')) return 'This account has changed site members many times in the last hour. Try again later.';
  return describeError(error);
}
