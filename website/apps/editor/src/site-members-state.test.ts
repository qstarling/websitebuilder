import { describe, expect, it } from 'vitest';
import { ApiError } from './api/client';
import type { SiteMember } from './api/site-members';
import { SITE_GONE, SOLE_OWNER_NOTE, canChange, cleanUsername, memberError } from './site-members-state';

const avery: SiteMember = { username: 'avery', role: 'owner' };
const bob: SiteMember = { username: 'bob', role: 'editor' };
const failure = (status: number, code: string) => new ApiError(status, code, `server: ${code}`, null);

describe('the members dialog’s rules', () => {
  it('keeps a site’s only owner: their role and membership cannot change', () => {
    expect(canChange(avery, [avery, bob])).toBe(false);
    expect(canChange(bob, [avery, bob])).toBe(true);
    const owners = [avery, { ...bob, role: 'owner' as const }];
    expect(canChange(avery, owners)).toBe(true);
  });

  it('reads a typed username as pb-api keeps it', () => {
    expect(cleanUsername('  Bob ')).toBe('bob');
  });

  it('says what a refusal means for the members', () => {
    expect(memberError(failure(404, 'unknown-user'), 'zed')).toBe('There is no account named zed.');
    // A site's own 404, whoever is being added: the person was taken out of it, or it was deleted.
    expect(memberError(failure(404, 'not-found'), 'zed')).toBe(SITE_GONE);
    expect(memberError(failure(404, 'not-found'))).toBe(SITE_GONE);
    expect(memberError(failure(409, 'last-owner'))).toBe(SOLE_OWNER_NOTE);
    expect(memberError(failure(429, 'rate-limited'))).toContain('in the last hour');
    expect(memberError(new Error('plain'))).toBe('plain');
  });
});
