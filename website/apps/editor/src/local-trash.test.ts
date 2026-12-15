import { describe, expect, it } from 'vitest';
import { alreadyRestored, isExpired, purgeAt, type TrashEntry } from './local-trash';
import type { ProjectMeta } from './projects';

const DAY = 86_400_000;

const entry = (id: string, deletedAt: number): TrashEntry => ({
  meta: { id, name: id, createdAt: 1, updatedAt: 1, revision: 1 },
  json: '{}',
  deletedAt,
});

describe('the local trash', () => {
  it('keeps an entry for 30 days', () => {
    expect(purgeAt(entry('a', 5))).toBe(5 + 30 * DAY);
    expect(isExpired(entry('a', 0), 30 * DAY)).toBe(true);
    expect(isExpired(entry('a', 0), 30 * DAY - 1)).toBe(false);
  });

  it('knows a project another tab restored already by its id and creation time', () => {
    const meta: ProjectMeta = { id: 'p', name: 'P', createdAt: 7, updatedAt: 8 };
    expect(alreadyRestored(meta, [{ ...meta, name: 'Renamed' }])).toBe(true);
    expect(alreadyRestored(meta, [{ ...meta, createdAt: 9 }])).toBe(false);
  });
});
