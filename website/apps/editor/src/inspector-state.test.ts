import { describe, expect, it } from 'vitest';
import { layoutUnavailableNote, vectorUnavailableNote } from './inspector-state';

describe('layoutUnavailableNote', () => {
  it('says whether the layout solver is loading, failed, or did not place the element', () => {
    expect(layoutUnavailableNote('loading')).toBe('Loading layout tools…');
    expect(layoutUnavailableNote('failed')).toMatch(/could not load.*Reload the page/);
    expect(layoutUnavailableNote('ready')).toBe('Not laid out on this page.');
  });
});

describe('vectorUnavailableNote', () => {
  it('says the vector tools are loading or failed, and that the fields still work', () => {
    expect(vectorUnavailableNote('loading')).toBe('Loading vector tools…');
    expect(vectorUnavailableNote('idle')).toBe('Loading vector tools…');
    expect(vectorUnavailableNote('failed')).toMatch(/could not load.*fields below still work/);
    expect(vectorUnavailableNote('ready')).toBe('');
  });
});
