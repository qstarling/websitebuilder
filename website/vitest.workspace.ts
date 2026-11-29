// Every package's tests in one run, so `pnpm run coverage` reports the whole repo at once. Each
// package keeps its own vitest config (or the defaults), as `pnpm run test` runs it.
export default ['packages/*', 'apps/*'];
