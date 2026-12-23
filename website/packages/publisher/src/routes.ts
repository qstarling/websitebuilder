/**
 * Page route -> file path. Routes come from the document, so they are treated as
 * hostile: only plain ASCII path segments are accepted, which rules out `..`,
 * absolute paths, backslashes, drive letters, and names that are special on Windows.
 */

const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
/** Files the publisher writes itself, so a page may not claim them as its first path segment. */
const GENERATED_NAMES = new Set(['sitemap.xml', 'robots.txt', 'feed.xml', '_headers']);

const MAX_SEGMENTS = 10;
const MAX_SEGMENT_LENGTH = 100;

export type RouteResult =
  | { ok: true; /** Normalised route, e.g. `/about`. */ route: string; /** File path, e.g. `about/index.html`. */ path: string }
  | { ok: false; reason: string };

/**
 * Maps a route to the file that serves it on a static host.
 * `/` is `index.html`, `/about` is `about/index.html` (so `/about` works without an extension), and
 * `/404` is `404.html`, the file most static hosts serve for unknown URLs.
 */
export function routeToPath(route: unknown): RouteResult {
  if (typeof route !== 'string') return { ok: false, reason: 'the route is not a string' };
  if (!route.startsWith('/')) return { ok: false, reason: 'the route must start with "/"' };

  // "/about/" and "/about" are the same page; so are "//about" and "/about".
  const segments = route.split('/').filter((segment) => segment !== '');
  if (segments.length > MAX_SEGMENTS) return { ok: false, reason: `the route is more than ${MAX_SEGMENTS} levels deep` };

  for (const segment of segments) {
    if (segment.length > MAX_SEGMENT_LENGTH) return { ok: false, reason: `a path segment is longer than ${MAX_SEGMENT_LENGTH} characters` };
    if (!SEGMENT.test(segment) || segment.endsWith('.')) {
      return { ok: false, reason: `"${segment}" is not a valid path segment (use letters, digits, "-", "_", "~", and "." inside a name)` };
    }
    if (WINDOWS_RESERVED.test(segment)) return { ok: false, reason: `"${segment}" is a reserved file name on Windows` };
  }
  if (segments.length > 0 && GENERATED_NAMES.has((segments[0] ?? '').toLowerCase())) {
    return { ok: false, reason: `"${segments[0]}" is a file the publisher generates` };
  }

  const normalised = `/${segments.join('/')}`;
  if (segments.length === 0) return { ok: true, route: '/', path: 'index.html' };
  if (segments.length === 1 && segments[0] === '404') return { ok: true, route: normalised, path: '404.html' };
  return { ok: true, route: normalised, path: `${segments.join('/')}/index.html` };
}

export interface PathConflict {
  /** The path that is a file, e.g. `404.html`. */
  file: string;
  /** The other path, which needs `file` to be a folder, e.g. `404.html/index.html`. */
  nested: string;
}

/**
 * Paths that are a file and also the directory of another path (`404.html` and `404.html/index.html`),
 * which no file system can hold. Comparison ignores case, because macOS and Windows do.
 */
export function findPathConflicts(paths: readonly string[]): PathConflict[] {
  const byLower = new Map<string, string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, path);
  }
  const conflicts: PathConflict[] = [];
  for (const nested of paths) {
    const parts = nested.toLowerCase().split('/');
    for (let length = 1; length < parts.length; length += 1) {
      const file = byLower.get(parts.slice(0, length).join('/'));
      if (file !== undefined) {
        conflicts.push({ file, nested });
        break;
      }
    }
  }
  return conflicts;
}
