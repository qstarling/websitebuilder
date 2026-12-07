import { trimTrailingSlashes } from '@portfolio-blog/document';

/**
 * Whether this editor has an account server, and where: pb-api names its API path in
 * `<meta name="pb-api" content="/api/v1">` when it serves the editor, and a build for a reverse proxy can write the
 * same meta (`PB_API_PATH`). Without it the editor is local-only and asks no server anything, so a static copy
 * logs no failed requests. Kept apart from the account code, which loads only when this answers a path.
 */

/**
 * The API's path, or null for none. Only a path on the editor's own origin counts: the session cookie and the
 * CSRF checks assume the API is same-origin, so a meta naming another origin (`https://...`, `//host`) is ignored.
 */
export function apiPath(root: Pick<Document, 'querySelector'>): string | null {
  const path = root.querySelector('meta[name="pb-api"]')?.getAttribute('content')?.trim() ?? '';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  return trimTrailingSlashes(path) || null;
}
