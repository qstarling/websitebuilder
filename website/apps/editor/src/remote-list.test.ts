import { describe, expect, it } from 'vitest';
import type { ProjectSummary } from './api/remote-projects';
import type { ProjectMeta, RemoteLink } from './projects';
import { BADGE_LABELS, accountOnly, badgeOf } from './remote-list';

const link = (projectId: string, userId = 'usr_a', syncedLocalRevision = 2): RemoteLink =>
  ({ userId, projectId, configuration: 'main', head: 'rev_1', syncedLocalRevision });
const meta = (id: string, revision: number, remote?: RemoteLink): ProjectMeta => ({ id, name: id, createdAt: 0, updatedAt: 0, revision, remote });
const summary = (id: string): ProjectSummary => ({ id, name: id, siteId: null, updatedAt: '', configurations: [] });

describe('the Projects dialog’s sync view', () => {
  it('badges each local project by where it stands for the signed-in account', () => {
    expect(badgeOf(meta('a', 1), 'usr_a')).toBe('device');
    expect(badgeOf(meta('b', 2, link('prj_b')), 'usr_a')).toBe('synced');
    expect(badgeOf(meta('c', 3, link('prj_c')), 'usr_a')).toBe('unsynced');
    expect(badgeOf(meta('d', 2, link('prj_d', 'usr_b')), 'usr_a')).toBe('other-account');
    expect(BADGE_LABELS.device).toBe('On this device');
  });

  it('lists the account’s projects that this device has no copy of', () => {
    const local = [meta('a', 1, link('prj_1')), meta('b', 1, link('prj_2', 'usr_b')), meta('c', 1)];
    expect(accountOnly(local, [summary('prj_1'), summary('prj_2'), summary('prj_3')], 'usr_a').map((p) => p.id)).toEqual(['prj_2', 'prj_3']);
  });
});
