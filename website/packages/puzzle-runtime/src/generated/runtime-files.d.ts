// The types of runtime-files.ts, which scripts/build.mjs writes and is not committed. Committed so that
// type-checking and lint work without a build; when runtime-files.ts exists TypeScript uses it instead.
// Keep the two in step.
export declare const PUZZLE_FILES: readonly { path: string; content: string }[];
