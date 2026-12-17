import { describe, expect, it } from 'vitest';
import type { Change } from './merge.js';
import { formatChanges, formatIssues, reportJson, summarize } from './report.js';

const changes: Change[] = [
  { status: 'M', kind: 'posts', id: 'post-abc', path: 'posts/hello-world.md', fields: ['title', 'body'], route: '/blog/hello', published: '2026-01-01T00:00:00Z' },
  { status: 'A', kind: 'posts', id: 'post-new', path: 'posts/new-idea.md', fields: ['title'], route: '/blog/new-idea', published: null, newId: true },
  { status: 'A', kind: 'posts', id: 'given', path: 'posts/given.md', fields: ['title'], route: '/blog/given', published: '2026-01-01T00:00:00Z' },
  { status: 'R', kind: 'posts', id: 'post-def', path: 'posts/moved.md', fields: ['title', 'route'], route: '/blog/new', from: '/blog/old', published: null },
  { status: 'D', kind: 'posts', id: 'post-ghi', path: 'posts/gone.md', fields: [], route: '/blog/gone', needsDelete: true },
  { status: 'D', kind: 'projects', id: 'p', path: 'projects/p.md', fields: [], route: '/p' },
  { status: 'M', kind: 'posts', id: 'post-jkl', path: 'posts/next-week.md', fields: ['publishedAt'], route: '/blog/next', published: '2026-12-22T09:00:00+01:00', scheduled: true },
];

describe('report', () => {
  it('lists the changes in columns', () => {
    expect(formatChanges(changes)).toBe([
      'M posts/hello-world.md  post-abc  title, body',
      'A posts/new-idea.md     (new)     /blog/new-idea  draft',
      'A posts/given.md        given     /blog/given  published',
      'R posts/moved.md        post-def  route /blog/old -> /blog/new; title',
      'D posts/gone.md         post-ghi  (needs --delete)',
      'D projects/p.md         p         deleted',
      'M posts/next-week.md    post-jkl  publishedAt; scheduled 2026-12-22T09:00:00+01:00',
      '',
    ].join('\n'));
    expect(formatChanges([])).toBe('');
  });

  it('lists errors, then warnings, with their lines', () => {
    expect(formatIssues({
      errors: [{ path: 'posts/bad.md', line: 3, code: 'duplicate-route', message: '"/about" is also page "about"' }],
      warnings: [{ path: 'posts', code: 'no-file', message: '1 post has no file' }],
    })).toBe('! posts/bad.md:3  error duplicate-route: "/about" is also page "about"\n~ posts  warning no-file: 1 post has no file\n');
  });

  it('sums the changes up, leaving out deletions that wait', () => {
    expect(summarize(changes)).toBe('2 changed, 2 added, 1 renamed, 1 deleted');
    expect(summarize([])).toBe('no changes');
  });

  it('prints one JSON object for scripts', () => {
    const json = JSON.parse(reportJson({ changes: changes.slice(0, 1), errors: [], warnings: [] }, { revision: 'rev_1' }));
    expect(json).toEqual({ changes: [changes[0]], warnings: [], errors: [], base: { revision: 'rev_1' } });
    expect(JSON.parse(reportJson({ changes: [], errors: [], warnings: [] })).base).toEqual({});
  });
});
