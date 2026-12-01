// The types of scene-interaction-wasm.ts, which scripts/build.mjs writes from crates/scene-interaction and is not
// committed. Committed so that type-checking and lint work without the Rust toolchain; when the file exists
// TypeScript uses it instead. Keep the two in step.
export declare const SCENE_WASM_BYTES: number;
export declare const SCENE_WASM_BASE64: string;
