import { describe, expect, it } from 'vitest';
import { isSiteName as publisherIsSiteName } from '@portfolio-blog/publisher';
import { isSiteName } from './names.js';

/**
 * pb-host has no runtime dependencies, so it keeps its own site-name check; the publisher (which the editor and the
 * CLI deploy with) has another. A name one accepts and the other refuses could be typed but never deployed.
 */
const CORPUS = [
  'a', 'z', '0', '9', 'ab', 'a1', '1a', 'a-b', 'a-1', 'blog', 'my-site', 'my-site-2', 'x'.repeat(48), 'x'.repeat(49),
  `a${'-b'.repeat(24)}`, 'x'.repeat(50), 'x'.repeat(51), 'x'.repeat(200), '', '-', '-a', 'a-', 'a--b', '--', 'Blog', 'A',
  'my_site', 'a.b', 'a b', ' a', 'a ', '../x', 'a/b', 'é', 'ab\n', '\na', 'a\u0000', 'ab-', `${'x'.repeat(48)}-`, 'xn--a',
];

describe('site names', () => {
  it('has 40 cases', () => expect(CORPUS).toHaveLength(40));

  it.each(CORPUS)('are judged alike by pb-host and the publisher: %j', (name) => {
    expect(isSiteName(name)).toBe(publisherIsSiteName(name));
  });
});
