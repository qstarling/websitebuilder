import { describe, expect, it } from 'vitest';
import {
  buildBreakpoints,
  containmentHeights,
  DEFAULT_BREAKPOINTS,
  rectDeclarations,
  resolveRects,
  type ResolvedRect,
} from './layout.js';
import type { RenderWarning } from './types.js';

const breakpoints = buildBreakpoints();
const rect = (minWidth: number, x = 0, y = 0, width = 100, height = 50): ResolvedRect => ({ minWidth, x, y, width, height });

function resolve(layout: unknown, custom = breakpoints) {
  const warnings: RenderWarning[] = [];
  const rects = resolveRects(layout, custom, 'n', (w) => warnings.push(w));
  return { rects, codes: warnings.map((w) => w.code) };
}

describe('buildBreakpoints', () => {
  it('starts from the defaults', () => {
    expect([...buildBreakpoints()]).toEqual(Object.entries(DEFAULT_BREAKPOINTS));
  });

  it('adds and overrides breakpoints', () => {
    const custom = buildBreakpoints({ tablet: 620, md: 800 });
    expect(custom.get('tablet')).toBe(620);
    expect(custom.get('md')).toBe(800);
    expect(custom.get('lg')).toBe(1024);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('throws for a width of %s', (width) => {
    expect(() => buildBreakpoints({ bad: width })).toThrow(RangeError);
  });
});

describe('resolveRects', () => {
  it('returns rects sorted by breakpoint width, whatever order they were written in', () => {
    const { rects } = resolve([
      { breakpoint: 'lg', x: 3, y: 3, width: 3, height: 3 },
      { breakpoint: 'base', x: 1, y: 1, width: 1, height: 1 },
      { breakpoint: 'md', x: 2, y: 2, width: 2, height: 2 },
    ]);
    expect(rects.map((r) => r.minWidth)).toEqual([0, 768, 1024]);
  });

  it('treats a missing layout as no layout, silently', () => {
    expect(resolve(undefined)).toEqual({ rects: [], codes: [] });
  });

  it('skips and reports unknown breakpoints, including names that exist on Object.prototype', () => {
    const { rects, codes } = resolve([
      { breakpoint: 'huge', x: 0, y: 0, width: 1, height: 1 },
      { breakpoint: 'constructor', x: 0, y: 0, width: 1, height: 1 },
      { breakpoint: '__proto__', x: 0, y: 0, width: 1, height: 1 },
    ]);
    expect(rects).toEqual([]);
    expect(codes).toEqual(['unknown-breakpoint', 'unknown-breakpoint', 'unknown-breakpoint']);
  });

  it.each([
    [{ breakpoint: 'base', x: Number.NaN, y: 0, width: 1, height: 1 }],
    [{ breakpoint: 'base', x: 0, y: 0, width: -1, height: 1 }],
    [{ breakpoint: 'base', x: 0, y: 0, width: 1, height: -1 }],
    [{ breakpoint: 'base', x: '0', y: 0, width: 1, height: 1 }],
    [{ breakpoint: 'base', x: 0, y: 0, width: 1 }],
    ['base'],
    [null],
  ])('skips the invalid rect %j', (entry) => {
    const { rects, codes } = resolve([entry]);
    expect(rects).toEqual([]);
    expect(codes).toEqual(['invalid-layout']);
  });

  it('allows negative positions and zero sizes', () => {
    const { rects, codes } = resolve([{ breakpoint: 'base', x: -10, y: -5, width: 0, height: 0 }]);
    expect(rects).toHaveLength(1);
    expect(codes).toEqual([]);
  });

  it('lets the last rect win when two share a width, and says so', () => {
    const { rects, codes } = resolve([
      { breakpoint: 'md', x: 1, y: 1, width: 1, height: 1 },
      { breakpoint: 'md', x: 9, y: 9, width: 9, height: 9 },
    ]);
    expect(rects).toEqual([{ minWidth: 768, x: 9, y: 9, width: 9, height: 9 }]);
    expect(codes).toEqual(['duplicate-breakpoint']);
  });

  it('rejects a layout that is not an array', () => {
    expect(resolve({ breakpoint: 'base' }).codes).toEqual(['invalid-layout']);
  });

  it('uses custom breakpoint names', () => {
    const custom = buildBreakpoints({ tablet: 620 });
    expect(resolve([{ breakpoint: 'tablet', x: 0, y: 0, width: 1, height: 1 }], custom).rects[0]?.minWidth).toBe(620);
  });
});

describe('rectDeclarations', () => {
  it('positions the node within its parent', () => {
    expect(rectDeclarations(rect(0, 10, 20.5, 300, 80))).toEqual([
      'position: absolute', 'left: 10px', 'top: 20.5px', 'width: 300px', 'height: 80px',
    ]);
  });
});

describe('containmentHeights', () => {
  it('is empty when nothing is laid out', () => {
    expect(containmentHeights([]).size).toBe(0);
  });

  it('takes the bottom edge of the lowest child', () => {
    const heights = containmentHeights([[rect(0, 0, 0, 10, 100)], [rect(0, 0, 40, 10, 100)]]);
    expect([...heights]).toEqual([[0, 140]]);
  });

  it('carries a child forward from the breakpoint it was declared at', () => {
    // a: 100 tall from base; b: appears at md and is taller.
    const heights = containmentHeights([[rect(0, 0, 0, 10, 100)], [rect(768, 0, 0, 10, 300)]]);
    expect([...heights]).toEqual([[0, 100], [768, 300]]);
  });

  it('lets a later rect shrink a child', () => {
    const heights = containmentHeights([[rect(0, 0, 0, 10, 500), rect(768, 0, 0, 10, 200)]]);
    expect([...heights]).toEqual([[0, 500], [768, 200]]);
  });

  it('ignores a child below the width of its first rect', () => {
    const heights = containmentHeights([[rect(0, 0, 0, 10, 100)], [rect(1024, 0, 0, 10, 900)]]);
    expect(heights.get(0)).toBe(100);
    expect(heights.get(1024)).toBe(900);
  });

  it('rounds up and never goes negative', () => {
    expect(containmentHeights([[rect(0, 0, 0.2, 10, 10)]]).get(0)).toBe(11);
    expect(containmentHeights([[rect(0, 0, -50, 10, 10)]]).get(0)).toBe(0);
  });
});
