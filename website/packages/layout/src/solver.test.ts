import { beforeAll, describe, expect, it } from 'vitest';
import { LayoutSolver, LayoutSolverError, WasmJsonError, loadLayoutSolver, loadLayoutSolverSync, snapTargets } from './index.js';
import { makeDoc, node, rect } from './test/fixtures.js';

let solver: LayoutSolver;
beforeAll(async () => {
  solver = await loadLayoutSolver();
});

const doc = makeDoc([
  node('card', 'container', 'home', { order: 0, layout: [rect('base', 10, 20, 300, 100), rect('md', 40, 60, 500, 200)] }),
  node('title', 'heading', 'card', { order: 0, layout: [rect('base', 5, 5, 50, 10)] }),
  node('text', 'text', 'card', { order: 1 }),
  node('side', 'container', 'home', { order: 1, layout: [rect('base', 400, 20, 100, 100)] }),
]);

describe('solve', () => {
  it('places nodes by the rects in effect at the width', () => {
    const narrow = solver.solve(doc, 'home', { width: 375 });
    const title = narrow.frames.find((f) => f.id === 'title')!;
    expect(title).toEqual({
      id: 'title',
      parentId: 'card',
      x: 15,
      y: 25,
      width: 50,
      height: 10,
      localX: 5,
      localY: 5,
      placement: 'absolute',
      contentSized: false,
    });
    expect(narrow.height).toBe(120);

    const wide = solver.solve(doc, 'home', { width: 1024 });
    expect(wide.frames.find((f) => f.id === 'card')).toMatchObject({ x: 40, y: 60, width: 500, height: 200 });
  });

  it('matches breakpoints against viewportWidth and custom breakpoints', () => {
    expect(solver.solve(doc, 'home', { width: 375, viewportWidth: 800 }).frames[0]).toMatchObject({ x: 40 });
    expect(solver.solve(doc, 'home', { width: 800, breakpoints: { md: 900 } }).frames[0]).toMatchObject({ x: 10 });
  });

  it('lists content-sized leaves until they are measured', () => {
    expect(solver.solve(doc, 'home', { width: 375 }).unmeasured).toEqual(['text']);
    const measured = solver.solve(doc, 'home', { width: 375, measured: { text: { width: 80, height: 18 } } });
    expect(measured.unmeasured).toEqual([]);
    expect(measured.frames.find((f) => f.id === 'text')).toMatchObject({ height: 18, contentSized: true, placement: 'static' });
  });

  it('keeps frames in document order, parents first', () => {
    expect(solver.solve(doc, 'home', { width: 375 }).frames.map((f) => f.id)).toEqual(['card', 'title', 'text', 'side']);
  });

  it('reports document problems as warnings and bad options as errors', () => {
    expect(solver.solve(doc, 'nope', { width: 375 }).warnings.map((w) => w.code)).toEqual(['missing-page']);
    expect(() => solver.solve(doc, 'home', { width: -1 })).toThrow(LayoutSolverError);
    expect(() => solver.solve(doc, 'home', { width: 100, breakpoints: { bad: Number.NaN } })).toThrow(LayoutSolverError);
  });

  it('loads synchronously too', () => {
    expect(loadLayoutSolverSync().solve(doc, 'home', { width: 375 }).frames).toHaveLength(4);
  });
});

describe('geometry', () => {
  const layout = () => solver.solve(doc, 'home', { width: 375 });

  it('hit-tests the topmost frame under a point', () => {
    expect(solver.hitTest(layout(), 20, 30)?.id).toBe('title');
    expect(solver.hitTest(layout(), 100, 100)?.id).toBe('card');
    expect(solver.hitTest(layout(), 5, 5)).toBeNull();
  });

  it('snaps a dragged node to its siblings and parent', () => {
    const result = solver.snap(layout(), 'side', { x: 313, y: 140, width: 100, height: 100 });
    // Left edge 313 -> the card's right edge at 310.
    expect(result.dx).toBe(-3);
    expect(result.box.x).toBe(310);
    expect(result.guides).toContainEqual({ axis: 'x', at: 310, from: 20, to: 240 });
  });

  it('snaps against the page for top-level nodes, or to explicit targets', () => {
    const page = layout();
    expect(snapTargets(page, 'card')[0]).toEqual({ x: 0, y: 0, width: 375, height: page.height });
    expect(snapTargets(page, 'title').map((t) => ('id' in t ? t.id : 'page'))).toEqual(['card', 'text']);
    const result = solver.snap(page, 'side', { x: 2, y: 2, width: 10, height: 10 }, { targets: [{ x: 0, y: 0, width: 1, height: 1 }], threshold: 1 });
    expect(result.dx).toBe(-1);
    expect(() => solver.snap(page, 'side', { x: 0, y: 0, width: 1, height: 1 }, { threshold: -1 })).toThrow(LayoutSolverError);
  });
});

describe('malformed responses', () => {
  /** An instance with the solver's exports that answers every call with `reply`. */
  function fakeInstance(reply: string): WebAssembly.Instance {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const bytes = new TextEncoder().encode(reply);
    const exports = {
      memory,
      pb_alloc: () => 0,
      pb_invoke: () => {
        new Uint8Array(memory.buffer, 4096, bytes.length).set(bytes);
        return bytes.length;
      },
      pb_output_ptr: () => 4096,
    };
    return { exports } as unknown as WebAssembly.Instance;
  }

  it.each([
    ['not JSON', 'not json'],
    ['truncated JSON', '{"ok": true, "value": {'],
    ['a bare value', '42'],
    ['null', 'null'],
    ['no ok field', '{"value": {"protocol": 1}}'],
    ['ok without a value', '{"ok": true}'],
    ['an error that is not a string', '{"ok": false, "error": 7}'],
  ])('throws LayoutSolverError for %s', (_label, reply) => {
    expect(() => new LayoutSolver(fakeInstance(reply))).toThrow(LayoutSolverError);
  });

  it('throws the generic WasmJsonError, which LayoutSolverError still names', () => {
    expect(LayoutSolverError).toBe(WasmJsonError);
    expect(() => new LayoutSolver(fakeInstance('null'))).toThrow(WasmJsonError);
  });

  it('still accepts a well-formed reply', () => {
    expect(() => new LayoutSolver(fakeInstance('{"ok": true, "value": {"protocol": 1}}'))).not.toThrow();
  });
});
