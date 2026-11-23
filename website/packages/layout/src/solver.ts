import { SOLVER_WASM_BASE64 } from './generated/solver-wasm.js';
import type { Box, Frame, PageLayout, SiteDocument, SnapOptions, SnapResult, SolveOptions } from './types.js';

/** The JSON protocol version this wrapper speaks (`PROTOCOL_VERSION` in crates/layout-solver/src/api.rs). */
const PROTOCOL = 1;

interface Exports {
  memory: WebAssembly.Memory;
  pb_alloc(len: number): number;
  pb_invoke(ptr: number, len: number): number;
  pb_output_ptr(): number;
}

type Response<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The solver failed on a bad request (bad options), crashed, or sent back a malformed response.
 * Bad document data never throws: it becomes warnings.
 */
export class LayoutSolverError extends Error {
  override name = 'LayoutSolverError';
}

let wasmModule: WebAssembly.Module | undefined;

function wasmBytes(): Uint8Array<ArrayBuffer> {
  const binary = atob(SOLVER_WASM_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Loads the solver. Compiles the Wasm once per page; later calls reuse the compiled module.
 * Prefer this over {@link loadLayoutSolverSync} in browsers, where large synchronous compiles
 * on the main thread may be refused.
 */
export async function loadLayoutSolver(): Promise<LayoutSolver> {
  wasmModule ??= await WebAssembly.compile(wasmBytes());
  return new LayoutSolver(await WebAssembly.instantiate(wasmModule));
}

/** Loads the solver synchronously: for Node, workers and tests. */
export function loadLayoutSolverSync(): LayoutSolver {
  wasmModule ??= new WebAssembly.Module(wasmBytes());
  return new LayoutSolver(new WebAssembly.Instance(wasmModule));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Where every node of a page lands at a given width, plus the editor geometry built on it.
 * Every call is synchronous and independent; one solver can be shared by the whole app.
 */
export class LayoutSolver {
  #instance: WebAssembly.Instance;

  /** Use {@link loadLayoutSolver}. */
  constructor(instance: WebAssembly.Instance) {
    this.#instance = instance;
    const { protocol } = this.#call<{ protocol: number }>({ op: 'version' });
    if (protocol !== PROTOCOL) {
      throw new LayoutSolverError(`Layout solver speaks protocol ${protocol}, this wrapper ${PROTOCOL}. Rebuild the package.`);
    }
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
    const input = encoder.encode(JSON.stringify(request));
    let text: string;
    try {
      const wasm = this.#instance.exports as unknown as Exports;
      const ptr = wasm.pb_alloc(input.length);
      new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
      const length = wasm.pb_invoke(ptr, input.length);
      // Read after the call: memory may have grown, which detaches older views.
      text = decoder.decode(new Uint8Array(wasm.memory.buffer, wasm.pb_output_ptr(), length));
    } catch (error) {
      // A trap leaves the instance in an unknown state, so the next call gets a fresh one.
      if (wasmModule) this.#instance = new WebAssembly.Instance(wasmModule);
      throw new LayoutSolverError(`The layout solver crashed: ${String(error)}`, { cause: error });
    }
    const response = parseResponse<T>(text);
    if (!response.ok) throw new LayoutSolverError(response.error);
    return response.value;
  }
}

/** Reads the solver's JSON reply, throwing {@link LayoutSolverError} if it is not one. */
function parseResponse<T>(text: string): Response<T> {
  let response: unknown;
  try {
    response = JSON.parse(text);
  } catch (error) {
    throw new LayoutSolverError(`The layout solver sent a response that is not JSON: ${String(error)}`, { cause: error });
  }
  if (typeof response === 'object' && response !== null) {
    const { ok, error } = response as { ok?: unknown; error?: unknown };
    if (ok === true && 'value' in response) return response as Response<T>;
    if (ok === false && typeof error === 'string') return response as Response<T>;
  }
  throw new LayoutSolverError('The layout solver sent a response without "ok" and "value" or "error".');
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
