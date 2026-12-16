/**
 * @fileoverview What an import (or push, or pull) would change, for people and for scripts. For people, one line per
 * change on stdout and one per problem on stderr:
 *
 *   M posts/hello-world.md  post-abc  title, body
 *   A posts/new-idea.md     (new)     /blog/new-idea  draft
 *   ! posts/bad.md:3  error duplicate-route: "/about" is also page "about"
 *
 * For scripts (`--json`), one object on stdout: `{changes, warnings, errors, base}`.
 */

import type { Issue, Issues } from './codec.js';
import type { Change } from './merge.js';

export interface Report extends Issues {
  changes: Change[];
}

function details(change: Change): string {
  const when = change.published === null ? 'draft' : change.scheduled ? `scheduled ${change.published}` : '';
  switch (change.status) {
    case 'A':
      return `${change.route}  ${when || 'published'}`;
    case 'D':
      return change.needsDelete ? '(needs --delete)' : 'deleted';
    case 'R': {
      const others = change.fields.filter((field) => field !== 'route');
      return [`route ${change.from} -> ${change.route}`, others.join(', '), change.scheduled ? when : ''].filter(Boolean).join('; ');
    }
    default:
      return [change.fields.join(', '), change.scheduled ? when : ''].filter(Boolean).join('; ');
  }
}

/** One line per change, in columns; ids and routes, which a server's document can carry, escaped. */
export function formatChanges(changes: readonly Change[]): string {
  changes = changes.map((change) => ({
    ...change, id: shown(change.id), route: shown(change.route),
    ...(change.from === undefined ? {} : { from: shown(change.from) }),
    ...(typeof change.published === 'string' ? { published: shown(change.published) } : {}),
  }));
  const ids = changes.map((change) => (change.newId ? '(new)' : change.id));
  const pathWidth = Math.max(0, ...changes.map((change) => change.path.length));
  const idWidth = Math.max(0, ...ids.map((id) => id.length));
  return changes.map((change, i) => `${change.status} ${change.path.padEnd(pathWidth)}  ${ids[i]!.padEnd(idWidth)}  ${details(change)}\n`).join('');
}

/**
 * A name from the outside (a file's, a server's) as it is safe to print: as is when it is printable ASCII, else
 * quoted, with everything else escaped, so it cannot move the cursor, recolour the terminal or reorder the line.
 */
export const shown = (name: string): string =>
  /^[\x20-\x7e]*$/.test(name) ? name : JSON.stringify(name).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Text with its control and format characters escaped: a message that quotes a file. */
export const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);

const issueLine = (mark: string, kind: string, issue: Issue) =>
  `${mark} ${shown(issue.path)}${issue.line === undefined ? '' : `:${issue.line}`}  ${kind} ${issue.code}: ${printable(issue.message)}\n`;

/** One line per error, then per warning. */
export const formatIssues = (issues: Issues): string =>
  issues.errors.map((issue) => issueLine('!', 'error', issue)).join('') + issues.warnings.map((issue) => issueLine('~', 'warning', issue)).join('');

/** "2 changed, 1 added": what the changes do, or "no changes". */
export function summarize(changes: readonly Change[]): string {
  const words = { M: 'changed', A: 'added', R: 'renamed', D: 'deleted' } as const;
  const counted = Object.entries(words).map(([status, word]) => [changes.filter((change) => change.status === status && !change.needsDelete).length, word] as const);
  return counted.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ') || 'no changes';
}

/** The report as `--json` prints it. */
export const reportJson = (report: Report, base: { revision?: string } = {}): string =>
  `${JSON.stringify({ changes: report.changes, warnings: report.warnings, errors: report.errors, base })}\n`;
