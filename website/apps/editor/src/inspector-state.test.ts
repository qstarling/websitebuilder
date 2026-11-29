import { describe, expect, it } from 'vitest';
import { layoutUnavailableNote } from './inspector-state';

describe('layoutUnavailableNote', () => {
  it('says whether the layout solver is loading, failed, or did not place the element', () => {
    expect(layoutUnavailableNote('loading')).toBe('Loading layout tools…');
    expect(layoutUnavailableNote('failed')).toMatch(/could not load.*Reload the page/);
    expect(layoutUnavailableNote('ready')).toBe('Not laid out on this page.');
  });
});
