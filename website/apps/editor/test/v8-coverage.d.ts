// @bcoe/v8-coverage 1.x has no types of its own; this is the part browser-coverage.ts uses.
declare module '@bcoe/v8-coverage' {
  interface RangeCov { startOffset: number; endOffset: number; count: number }
  interface FunctionCov { functionName: string; isBlockCoverage: boolean; ranges: RangeCov[] }
  interface ScriptCov { scriptId: string; url: string; functions: FunctionCov[] }
  export function mergeScriptCovs(scriptCovs: ScriptCov[]): ScriptCov | undefined;
}
