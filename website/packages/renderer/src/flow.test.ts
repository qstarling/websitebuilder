import { describe, expect, it } from 'vitest';
import { DEFAULT_FLOW, flowDeclarations, flowItemDeclarations, resolveFlow } from './flow.js';
import { buildBreakpoints } from './layout.js';
import type { RenderWarning } from './types.js';

const breakpoints = buildBreakpoints();

function resolve(flow: unknown) {
  const warnings: RenderWarning[] = [];
  const rules = resolveFlow(flow, breakpoints, 'n', (w) => warnings.push(w));
  return { rules, warnings };
}

describe('resolveFlow', () => {
  it('treats a missing flow as no flow, silently', () => {
    expect(resolve(undefined)).toEqual({ rules: [], warnings: [] });
  });

  it('sorts rules by breakpoint and fills in defaults', () => {
    const { rules, warnings } = resolve([
      { breakpoint: 'md', direction: 'row', gap: 8, wrap: true, justify: 'space-between' },
      { breakpoint: 'base', direction: 'column' },
    ]);
    expect(warnings).toEqual([]);
    expect(rules).toEqual([
      DEFAULT_FLOW,
      { ...DEFAULT_FLOW, minWidth: 768, direction: 'row', gap: 8, wrap: true, justify: 'space-between' },
    ]);
  });

  it('skips bad rules with the same codes and messages as the solver', () => {
    const { rules, warnings } = resolve([
      'row',
      { breakpoint: 'huge', direction: 'row' },
      { breakpoint: 'sm' },
      { breakpoint: 'md', direction: 'diagonal' },
      { breakpoint: 'lg', direction: 'row', align: 'baseline' },
      { breakpoint: 'lg', direction: 'row', wrap: 'yes' },
      { breakpoint: 'xl', direction: 'row', gap: -2 },
      { breakpoint: 'xl', direction: 'row', padding: null },
    ]);
    expect(rules).toEqual([]);
    expect(warnings.map((w) => w.message)).toEqual([
      'A flow rule must be an object.',
      'Unknown breakpoint "huge"; its flow rule was skipped.',
      'Flow rule for "sm" was skipped: direction is required.',
      'Flow rule for "md" was skipped: direction must be one of row, column.',
      'Flow rule for "lg" was skipped: align must be one of start, center, end, stretch.',
      'Flow rule for "lg" was skipped: wrap must be true or false.',
      'Flow rule for "xl" was skipped: gap must be a non-negative number.',
      'Flow rule for "xl" was skipped: padding must be a non-negative number.',
    ]);
    expect(resolve({}).warnings[0]?.code).toBe('invalid-flow');
  });

  it('lets the last rule at a breakpoint win, and says so', () => {
    const { rules, warnings } = resolve([
      { breakpoint: 'base', direction: 'row' },
      { breakpoint: 'base', direction: 'column', gap: 4 },
    ]);
    expect(rules).toEqual([{ ...DEFAULT_FLOW, gap: 4 }]);
    expect(warnings.map((w) => w.code)).toEqual(['duplicate-breakpoint']);
  });
});

describe('declarations', () => {
  it('always writes the full flex set, so a wider rule replaces a narrower one', () => {
    expect(flowDeclarations({ ...DEFAULT_FLOW, direction: 'row', gap: 12.5, padding: 4, align: 'end', justify: 'center', wrap: true })).toEqual([
      'display: flex',
      'flex-direction: row',
      'flex-wrap: wrap',
      'gap: 12.5px',
      'padding: 4px',
      'align-items: flex-end',
      'justify-content: center',
      'align-content: flex-start',
    ]);
  });

  it('sizes a flow child by its rect and leaves placement to the flow', () => {
    const rect = { minWidth: 0, x: 40, y: 50, width: 100, height: 60 };
    expect(flowItemDeclarations(rect, false)).toEqual(['flex: none', 'width: 100px', 'height: 60px']);
    expect(flowItemDeclarations(rect, true)).toEqual(['flex: none', 'width: 100px', 'min-height: 60px']);
  });
});
