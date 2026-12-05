/**
 * Where publishing keeps what it remembers per project: the site address (`publish-state.ts`) and the host's site
 * name (`hosting.ts`). Apart from them, so that forgetting a deleted project's settings does not load publishing,
 * which the editor fetches only when the site is first published.
 */

import type { StorageLike } from './projects';

/** Each project's site address (for the sitemap and RSS feed), by project id. */
export const SITE_URL_KEY_PREFIX = 'portfolio-builder-site-url:';
/** Each project's site name on the host, by project id. */
export const SITE_NAME_KEY_PREFIX = 'portfolio-builder-site-name:';

/** Forgets a deleted project's site address and site name. */
export function forgetPublishing(storage: StorageLike, projectId: string): void {
  for (const prefix of [SITE_URL_KEY_PREFIX, SITE_NAME_KEY_PREFIX]) {
    try {
      storage.removeItem(prefix + projectId);
    } catch {
      // Only a convenience; nothing to do.
    }
  }
}
