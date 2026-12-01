import { LayoutSolverError, WasmJson, WasmJsonError, wasmBytes } from './bridge.js';
import { SOLVER_WASM_BASE64 } from './generated/solver-wasm.js';
import type { Box, Frame, PageLayout, SiteDocument, SnapOptions, SnapResult, SolveOptions } from './types.js';

export { LayoutSolverError, WasmJsonError };

/** The JSON protocol version this wrapper speaks (`PROTOCOL_VERSION` in crates/layout-solver/src/api.rs). */
const PROTOCOL = 1;

let wasmModule: WebAssembly.Module | undefined;

/**
 * Loads the solver. Compiles the Wasm once per page; later calls reuse the compiled module.
 * Prefer this over {@link loadLayoutSolverSync} in browsers, where large synchronous compiles
 * on the main thread may be refused.
 */
export async function loadLayoutSolver(): Promise<LayoutSolver> {
  wasmModule ??= await WebAssembly.compile(wasmBytes(SOLVER_WASM_BASE64));
  return new LayoutSolver(await WebAssembly.instantiate(wasmModule));
}

/** Loads the solver synchronously: for Node, workers and tests. */
export function loadLayoutSolverSync(): LayoutSolver {
  wasmModule ??= new WebAssembly.Module(wasmBytes(SOLVER_WASM_BASE64));
  return new LayoutSolver(new WebAssembly.Instance(wasmModule));
}

/**
 * Where every node of a page lands at a given width, plus the editor geometry built on it.
 * Every call is synchronous and independent; one solver can be shared by the whole app.
 */
export class LayoutSolver {
  #wasm: WasmJson;

  /** Use {@link loadLayoutSolver}. */
  constructor(instance: WebAssembly.Instance) {
    this.#wasm = new WasmJson(instance, 'layout solver', PROTOCOL, () => wasmModule && new WebAssembly.Instance(wasmModule));
  }

  /**
   * Lays out `pageId` at `options.width`, by the same rules the renderer turns into CSS.
   * Throws {@link LayoutSolverError} for bad options; problems in the document are `warnings`.
   */
  solve(document: SiteDocument, pageId: string, options: SolveOptions): PageLayout {
    return this.#call<PageLayout>({
      op: 'solve',
      document,
      pageId,
      width: options.width,
      viewportWidth: options.viewportWidth,
      breakpoints: options.breakpoints,
      measured: options.measured ?? {},
    });
  }

  /** The topmost frame under a point in page coordinates, or `null`. Later frames paint over earlier ones. */
  hitTest(layout: PageLayout, x: number, y: number): Frame | null {
    const index = this.#call<number | null>({ op: 'hitTest', boxes: layout.frames.map(toBox), x, y });
    return index === null ? null : (layout.frames[index] ?? null);
  }

  /**
   * Snaps `box` (where `nodeId` is being dragged to, in page coordinates) to the edges and
   * centres of its parent and siblings, and returns the guides to draw.
   */
  snap(layout: PageLayout, nodeId: string, box: Box, options: SnapOptions = {}): SnapResult {
    return this.#call<SnapResult>({
      op: 'snap',
      box: toBox(box),
      targets: (options.targets ?? snapTargets(layout, nodeId)).map(toBox),
      threshold: options.threshold ?? 6,
    });
  }

  #call<T>(request: Record<string, unknown>): T {
    return this.#wasm.call<T>(request);
  }
}

function toBox({ x, y, width, height }: Box): Box {
  return { x, y, width, height };
}

/** A node's parent (or the page) and its siblings, which is what a dragged node lines up with. */
export function snapTargets(layout: PageLayout, nodeId: string): Box[] {
  const self = layout.frames.find((frame) => frame.id === nodeId);
  const parentId = self ? self.parentId : null;
  const parent = parentId === null ? undefined : layout.frames.find((frame) => frame.id === parentId);
  const container: Box = parent ?? { x: 0, y: 0, width: layout.width, height: layout.height };
  const siblings = layout.frames.filter((frame) => frame.parentId === parentId && frame.id !== nodeId);
  return [container, ...siblings];
}
