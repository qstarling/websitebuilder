/**
 * Talking JSON to a Wasm module built with `wasm-json-bridge` (crates/wasm-json-bridge): the layout solver, the
 * vector geometry and the scene interaction (packages/scene-runtime) each answer one request with one
 * `{ ok, value }` or `{ ok, error }` response. It imports nothing, so `@portfolio-blog/layout/bridge` can be
 * bundled without the solver.
 */

interface Exports {
  memory: WebAssembly.Memory;
  pb_alloc(len: number): number;
  pb_invoke(ptr: number, len: number): number;
  pb_output_ptr(): number;
}

type Response<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A module built with `wasm-json-bridge` failed on a bad request, crashed, or sent back a malformed response. Bad
 * document data never throws: the solver reports it as warnings, the geometry skips bad shapes, and the scene
 * interaction clamps what it can.
 */
export class WasmJsonError extends Error {
  override name = 'WasmJsonError';
}

/** The name the layout solver and the vector geometry first threw {@link WasmJsonError} under. */
export const LayoutSolverError = WasmJsonError;
export type LayoutSolverError = WasmJsonError;

/** The bytes of a module embedded as base64. */
export function wasmBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One instance of a module, checked to speak `protocol`. */
export class WasmJson {
  #instance: WebAssembly.Instance;
  readonly #label: string;
  readonly #fresh: () => WebAssembly.Instance | undefined;

  /**
   * `label` names the module in errors; `fresh` makes a new instance after a crash (or `undefined` when there is no
   * module to make one from).
   */
  constructor(instance: WebAssembly.Instance, label: string, protocol: number, fresh: () => WebAssembly.Instance | undefined) {
    this.#instance = instance;
    this.#label = label;
    this.#fresh = fresh;
    const { protocol: spoken } = this.call<{ protocol: number }>({ op: 'version' });
    if (spoken !== protocol) {
      throw new WasmJsonError(`The ${label} speaks protocol ${spoken}, this wrapper ${protocol}. Rebuild the package.`);
    }
  }

  call<T>(request: Record<string, unknown>): T {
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
      this.#instance = this.#fresh() ?? this.#instance;
      throw new WasmJsonError(`The ${this.#label} crashed: ${String(error)}`, { cause: error });
    }
    const response = this.#parse<T>(text);
    if (!response.ok) throw new WasmJsonError(response.error);
    return response.value;
  }

  /** Reads the module's JSON reply, throwing {@link WasmJsonError} if it is not one. */
  #parse<T>(text: string): Response<T> {
    let response: unknown;
    try {
      response = JSON.parse(text);
    } catch (error) {
      throw new WasmJsonError(`The ${this.#label} sent a response that is not JSON: ${String(error)}`, { cause: error });
    }
    if (typeof response === 'object' && response !== null) {
      const { ok, error } = response as { ok?: unknown; error?: unknown };
      if (ok === true && 'value' in response) return response as Response<T>;
      if (ok === false && typeof error === 'string') return response as Response<T>;
    }
    throw new WasmJsonError(`The ${this.#label} sent a response without "ok" and "value" or "error".`);
  }
}
