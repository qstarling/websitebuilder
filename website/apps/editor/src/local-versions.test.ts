import { describe, expect, it } from 'vitest';
import { memoryVault } from './local-vault';
import { POLICY, due, evictOldest, planVersions, withRoom, type VersionInfo } from './local-versions';

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = 100 * DAY;

/** Versions of `projectId` saved at each of `ages` before NOW, keyed from `firstKey`. */
function versions(projectId: string, ages: number[], firstKey = 1, bytes = 10): VersionInfo[] {
  return ages.map((age, index) => ({ key: firstKey + index, projectId, savedAt: NOW - age, bytes }));
}

describe('due', () => {
  it('keeps a first version at once, then one per interval', () => {
    expect(due(undefined, NOW, POLICY.interval)).toBe(true);
    const [newest] = versions('a', [9 * MINUTE]);
    expect(due(newest, NOW, POLICY.interval)).toBe(false);
    expect(due(newest, NOW + MINUTE, POLICY.interval)).toBe(true);
    // Forced, before something replaces the document.
    expect(due(newest, NOW, 0)).toBe(true);
  });
});

describe('planVersions', () => {
  it('keeps at most 30 versions of a project, dropping the oldest', () => {
    const ages = Array.from({ length: 32 }, (_, index) => (32 - index) * MINUTE);
    const drop = planVersions(versions('a', ages), NOW, POLICY);
    expect(drop.sort((x, y) => x - y)).toEqual([1, 2]);
  });

  it('drops versions older than 30 days, but never a project\'s newest', () => {
    const entries = [...versions('a', [40 * DAY, 31 * DAY, 2 * DAY]), ...versions('b', [45 * DAY, 35 * DAY], 10)];
    expect(planVersions(entries, NOW, POLICY).sort((x, y) => x - y)).toEqual([1, 2, 10]);
  });

  it('keeps the total under its cap, dropping the oldest across all projects first', () => {
    const entries = [...versions('a', [5 * MINUTE, MINUTE], 1, 40), ...versions('b', [4 * MINUTE, 2 * MINUTE], 10, 40)];
    expect(planVersions(entries, NOW, { ...POLICY, totalBytes: 100 }).sort((x, y) => x - y)).toEqual([1, 10]);
    // Each project's newest stays even over the cap.
    expect(planVersions(entries, NOW, { ...POLICY, totalBytes: 10 }).sort((x, y) => x - y)).toEqual([1, 10]);
  });

  it('drops nothing within the policy', () => {
    expect(planVersions(versions('a', [3 * DAY, DAY, MINUTE]), NOW, POLICY)).toEqual([]);
  });
});

describe('evictOldest', () => {
  it('picks the oldest quarter of all versions, never a project\'s newest', () => {
    const entries = [...versions('a', [8, 7, 6, 5, 4]), ...versions('b', [9, 3, 2], 10)];
    expect(evictOldest(entries).sort((x, y) => x - y)).toEqual([1, 10]);
    expect(evictOldest(versions('a', [1]))).toEqual([]);
  });
});

describe('withRoom', () => {
  const quotaError = () => new DOMException('full', 'QuotaExceededError');

  it('makes room by dropping the oldest versions, then writes again once', async () => {
    const vault = memoryVault({ quota: 100 });
    await vault.addVersion('a', 1, 'x'.repeat(30));
    await vault.addVersion('a', 2, 'x'.repeat(30));
    await vault.addVersion('a', 3, 'x'.repeat(30));
    await withRoom(vault, () => vault.addVersion('b', 4, 'y'.repeat(30)));
    expect((await vault.listVersions()).map((v) => v.savedAt)).toEqual([2, 3, 4]);
  });

  it('gives up after one more try, with the quota error', async () => {
    const vault = memoryVault();
    let tries = 0;
    await expect(withRoom(vault, async () => {
      tries++;
      throw quotaError();
    })).rejects.toThrow('full');
    expect(tries).toBe(2);
  });

  it('passes any other error on without trying again', async () => {
    let tries = 0;
    await expect(withRoom(memoryVault(), async () => {
      tries++;
      throw new Error('broken');
    })).rejects.toThrow('broken');
    expect(tries).toBe(1);
  });
});
