// Records the hashes of the published files of the documents in packages/publisher/src/test/golden/, at the last
// version-10 commit, in packages/publisher/src/test/v10-output.json, which publish.golden.test.ts then checks
// against after every format change. Run from `website/` after `pnpm run build`: node scripts/w7-golden.mjs
import { spawnSync } from 'node:child_process';

const run = spawnSync('pnpm', ['--filter', '@portfolio-blog/publisher', 'exec', 'vitest', 'run', 'src/publish.golden.test.ts'], {
  env: { ...process.env, W7_GOLDEN: 'write' },
  stdio: 'inherit',
});
process.exit(run.status ?? 1);
