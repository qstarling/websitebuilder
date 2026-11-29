// The types of vector-wasm.ts, which scripts/build-wasm.mjs writes from crates/vector-geometry
// and is not committed. Committed so that type-checking and lint work without the Rust
// toolchain; when vector-wasm.ts exists TypeScript uses it instead. Keep the two in step.
export declare const VECTOR_WASM_BYTES: number;
export declare const VECTOR_WASM_BASE64: string;
