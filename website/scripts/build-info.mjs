// Writes dist/build-info.json in the package the build runs in, for its `version` command: the version, commit and
// date a release build passes in PB_VERSION, PB_COMMIT and SOURCE_DATE_EPOCH (the commit's time, so the same commit
// always builds the same files). Without PB_VERSION it writes a file with no version, and the package reports its
// package.json version plus "-dev". (Writing rather than removing it matters: turbo restores a cached build's files
// over dist/ without removing any, so a release build's file would otherwise outlive a later development build.)
import { mkdirSync, writeFileSync } from 'node:fs';

const file = 'dist/build-info.json';
const { PB_VERSION, PB_COMMIT = '', SOURCE_DATE_EPOCH } = process.env;
const date = SOURCE_DATE_EPOCH ? new Date(Number(SOURCE_DATE_EPOCH) * 1000).toISOString() : '';
mkdirSync('dist', { recursive: true });
writeFileSync(file, `${JSON.stringify(PB_VERSION ? { version: PB_VERSION.replace(/^v/, ''), commit: PB_COMMIT, date } : {})}\n`);
