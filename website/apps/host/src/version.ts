/** Which build of pb-host this is: dist/build-info.json from a release build, or package.json's version plus "-dev". */

import { readFileSync } from 'node:fs';

export interface BuildInfo {
  version: string;
  commit: string;
  date: string;
}

const readJson = (name: string, base: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(new URL(name, base), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** Reads the build's info beside `base`, this module's URL: in dist/ once built, and package.json above it. */
export function buildInfo(base: string = import.meta.url): BuildInfo {
  const built = readJson('./build-info.json', base);
  if (typeof built?.version === 'string') {
    return { version: built.version, commit: String(built.commit ?? ''), date: String(built.date ?? '') };
  }
  return { version: `${String(readJson('../package.json', base)?.version ?? '0.0.0')}-dev`, commit: '', date: '' };
}

/** One line for people: `pb-host 1.2.3 (commit 1db3b6b, 2026-12-01T10:00:00.000Z)`. */
export function versionLine(name: string, info: BuildInfo): string {
  const details = [info.commit && `commit ${info.commit.slice(0, 12)}`, info.date].filter(Boolean);
  return `${name} ${info.version}${details.length > 0 ? ` (${details.join(', ')})` : ''}\n`;
}
