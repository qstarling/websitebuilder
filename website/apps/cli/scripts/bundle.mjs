// Bundles the CLI and the workspace packages it uses into one ES module, dist/pb.mjs: what the release packs as
// pb-cli-<version>.tgz, which `npm install -g` installs with no dependencies (RELEASING.md). Then checks that it runs.
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/bin.ts'],
  outfile: 'dist/pb.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
});
const run = spawnSync(process.execPath, ['dist/pb.mjs', 'version'], { encoding: 'utf8' });
if (run.status !== 0 || !run.stdout.startsWith('pb ')) {
  console.error(`bundle: dist/pb.mjs does not run (exit ${run.status}):\n${run.stdout}${run.stderr}`);
  process.exit(1);
}
