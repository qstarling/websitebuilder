// Writes dist/build-info.json in the package the build runs in, for its `version` command: the version, commit and
// date a release build passes in PB_VERSION, PB_COMMIT and SOURCE_DATE_EPOCH (the commit's time, so the same commit
// always builds the same files). Without PB_VERSION it removes the file, and the package reports its package.json
// version plus "-dev".
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';

const file = 'dist/build-info.json';
const { PB_VERSION, PB_COMMIT = '', SOURCE_DATE_EPOCH } = process.env;
if (PB_VERSION) {
  const date = SOURCE_DATE_EPOCH ? new Date(Number(SOURCE_DATE_EPOCH) * 1000).toISOString() : '';
  mkdirSync('dist', { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: PB_VERSION.replace(/^v/, ''), commit: PB_COMMIT, date })}\n`);
} else {
  rmSync(file, { force: true });
}
