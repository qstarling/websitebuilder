import { describe, expect, it } from 'vitest';
import type { DeletedProject, ProjectSummary } from './api/remote-projects';
import type { ProjectMeta, RemoteLink } from './projects';
import { BADGE_LABELS, accountOnly, badgeOf, latest, restoredMessage, trashNote } from './remote-list';

const link = (projectId: string, userId = 'usr_a', syncedLocalRevision = 2): RemoteLink =>
  ({ userId, projectId, configuration: 'main', head: 'rev_1', syncedLocalRevision });
const meta = (id: string, revision: number, remote?: RemoteLink): ProjectMeta => ({ id, name: id, createdAt: 0, updatedAt: 0, revision, remote });
const summary = (id: string): ProjectSummary => ({ id, name: id, siteId: null, owner: true, updatedAt: '', configurations: [] });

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

describe('the account’s deleted projects', () => {
  const deleted = (siteId: string | null, purgeAt: string | null): DeletedProject =>
    ({ id: 'prj_1', name: 'Blog', siteId, deletedAt: '2026-12-01T10:00:00Z', purgeAt, bytesUsed: 10 });

  it('says when one is removed for good, and that it counts toward storage until then', () => {
    const now = Date.parse('2026-12-03T10:00:00Z');
    const note = trashNote(deleted(null, '2026-12-31T10:00:00Z'), now);
    const day = new Date('2026-12-31T10:00:00Z').toLocaleDateString(undefined, { dateStyle: 'medium' });
    expect(note).toBe(`Deleted 2 days ago. It still counts toward your storage until it is removed for good on ${day}.`);
    expect(trashNote(deleted(null, null), now)).toBe('Deleted 2 days ago. It is not set to be removed for good, and counts toward your storage.');
  });

  it('says plainly when one comes back as the person’s own, out of the site it was in', () => {
    expect(restoredMessage(deleted('site_1', null), { siteId: 'site_1' })).toBe('Restored Blog to your account.');
    expect(restoredMessage(deleted(null, null), { siteId: null })).toBe('Restored Blog to your account.');
    expect(restoredMessage(deleted('site_1', null), { siteId: null }))
      .toBe('Restored Blog as your own project: you are no longer in the site it was in, so it is no longer shared.');
  });
});

describe('reading a list again', () => {
  it('hands on only the latest read’s answer, so a slow older one cannot put back what changed since', async () => {
    const answers: ((value: number) => void)[] = [];
    const read = latest(() => new Promise<number>((resolve) => answers.push(resolve)));
    const [first, second] = [read(), read()];
    answers[1]!(2);
    answers[0]!(1);
    expect(await second).toBe(2);
    expect(await first).toBeUndefined();
  });

  it('hands on only the latest read’s failure, so a slow older one cannot stand over a later answer', async () => {
    const answers: { resolve(value: number): void; reject(error: Error): void }[] = [];
    const read = latest(() => new Promise<number>((resolve, reject) => answers.push({ resolve, reject })));
    const [first, second] = [read(), read()];
    answers[1]!.resolve(2);
    answers[0]!.reject(new Error('offline'));
    expect(await first).toBeUndefined();
    expect(await second).toBe(2);
    const third = read();
    answers[2]!.reject(new Error('offline'));
    await expect(third).rejects.toThrow('offline');
  });
});
