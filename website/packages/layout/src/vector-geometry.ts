import { WasmJson, wasmBytes } from './bridge.js';

// Snapping for vector editing, here too so that a page loading this entry on demand gets it with the geometry.
export { snapBox, snapPoint } from './snap-point.js';
import { VECTOR_WASM_BASE64 } from './generated/vector-wasm.js';
import type {
  Box,
  NormalizedPath,
  PathModel,
  ShapeBounds,
  ShapeHit,
  ShapeTransform,
  ShapeTransformResult,
  SplitResult,
  VectorShape,
} from './types.js';

/** The JSON protocol version this wrapper speaks (`PROTOCOL_VERSION` in crates/vector-geometry/src/api.rs). */
const PROTOCOL = 1;

let wasmModule: WebAssembly.Module | undefined;

/**
 * Loads the vector geometry. Compiles the Wasm once per page; later calls reuse it. It is about as large as the
 * layout solver, so it is its own entry point (`@portfolio-blog/layout/vector`): import it on demand, and an
 * editor that never edits a vector never downloads it.
 */
export async function loadVectorGeometry(): Promise<VectorGeometry> {
  wasmModule ??= await WebAssembly.compile(wasmBytes(VECTOR_WASM_BASE64));
  return new VectorGeometry(await WebAssembly.instantiate(wasmModule));
}

/** Loads the vector geometry synchronously: for Node, workers and tests. */
export function loadVectorGeometrySync(): VectorGeometry {
  wasmModule ??= new WebAssembly.Module(wasmBytes(VECTOR_WASM_BASE64));
  return new VectorGeometry(new WebAssembly.Instance(wasmModule));
}

/**
 * The geometry of a vector node's shapes, in its viewBox's units: path data, bounds, hit testing and transforms,
 * computed in Rust (crates/vector-geometry). Every call is synchronous and independent.
 */
export class VectorGeometry {
  #wasm: WasmJson;

  /** Use {@link loadVectorGeometry}. */
  constructor(instance: WebAssembly.Instance) {
    this.#wasm = new WasmJson(instance, 'vector geometry', PROTOCOL, () => wasmModule && new WebAssembly.Instance(wasmModule));
  }

  /** Path data rewritten canonically, with its anchor model. Throws `LayoutSolverError` if it is malformed. */
  normalizePath(d: string): NormalizedPath {
    return this.#wasm.call<NormalizedPath>({ op: 'vectorNormalizePath', d });
  }

  /** The path data for a model, as {@link normalizePath} writes it. */
  pathToD(model: PathModel): string {
    return this.#wasm.call<{ d: string }>({ op: 'vectorPathFromModel', model }).d;
  }

  /** Tight bounds of each shape after its rotation, without its stroke. */
  shapeBounds(shapes: readonly VectorShape[]): ShapeBounds {
    return this.#wasm.call<ShapeBounds>({ op: 'vectorBounds', shapes });
  }

  /**
   * The topmost shape at a point: later shapes paint over earlier ones. An outline counts within `tolerance` plus
   * half its stroke, an inside when the shape is filled.
   */
  hitTestShapes(shapes: readonly VectorShape[], x: number, y: number, tolerance = 0): ShapeHit | null {
    return this.#wasm.call<ShapeHit | null>({ op: 'vectorHitTest', shapes, x, y, tolerance });
  }

  /** Indices of the shapes a marquee touches, in order. */
  shapesInRect(shapes: readonly VectorShape[], rect: Box): number[] {
    return this.#wasm.call<number[]>({ op: 'vectorMarquee', shapes, rect });
  }

  /** Moves, scales or rotates every shape. See {@link ShapeTransformResult.converted}. */
  transformShapes(shapes: readonly VectorShape[], transform: ShapeTransform): ShapeTransformResult {
    return this.#wasm.call<ShapeTransformResult>({ op: 'vectorTransform', shapes, transform });
  }

  /** Inserts an anchor at `t` (between 0 and 1, exclusive) on a segment, keeping the path's shape. */
  splitSegment(d: string, subpath: number, segment: number, t: number): SplitResult {
    return this.#wasm.call<SplitResult>({ op: 'vectorSplitSegment', d, subpath, segment, t });
  }

  /** The shape as an equivalent path, keeping its id, name and paint. */
  shapeToPath(shape: VectorShape): VectorShape {
    return this.#wasm.call<VectorShape>({ op: 'vectorToPath', shape });
  }
}
