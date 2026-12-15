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

/** One line per change, in columns. */
export function formatChanges(changes: readonly Change[]): string {
  const ids = changes.map((change) => (change.newId ? '(new)' : change.id));
  const pathWidth = Math.max(0, ...changes.map((change) => change.path.length));
  const idWidth = Math.max(0, ...ids.map((id) => id.length));
  return changes.map((change, i) => `${change.status} ${change.path.padEnd(pathWidth)}  ${ids[i]!.padEnd(idWidth)}  ${details(change)}\n`).join('');
}

const issueLine = (mark: string, kind: string, issue: Issue) =>
  `${mark} ${issue.path}${issue.line === undefined ? '' : `:${issue.line}`}  ${kind} ${issue.code}: ${issue.message}\n`;

/** One line per error, then per warning. */
export const formatIssues = (issues: Issues): string =>
  issues.errors.map((issue) => issueLine('!', 'error', issue)).join('') + issues.warnings.map((issue) => issueLine('~', 'warning', issue)).join('');

/** "2 changed, 1 added": what the changes do, or "no changes". */
export function summarize(changes: readonly Change[]): string {
  const counts: [string, number][] = [
    ['changed', changes.filter((change) => change.status === 'M').length],
    ['added', changes.filter((change) => change.status === 'A').length],
    ['renamed', changes.filter((change) => change.status === 'R').length],
    ['deleted', changes.filter((change) => change.status === 'D' && !change.needsDelete).length],
  ];
  return counts.filter(([, n]) => n > 0).map(([word, n]) => `${n} ${word}`).join(', ') || 'no changes';
}

/** The report as `--json` prints it. */
export const reportJson = (report: Report, base: { revision?: string } = {}): string =>
  `${JSON.stringify({ changes: report.changes, warnings: report.warnings, errors: report.errors, base })}\n`;
