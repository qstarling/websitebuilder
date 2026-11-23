// The types of solver-wasm.ts, which scripts/build-wasm.mjs writes from crates/layout-solver
// and is not committed. Committed so that type-checking and lint work without the Rust
// toolchain; when solver-wasm.ts exists TypeScript uses it instead. Keep the two in step.
export declare const SOLVER_WASM_BYTES: number;
export declare const SOLVER_WASM_BASE64: string;
