/**
 * The site's `_headers` file, in the syntax Netlify, Cloudflare Pages and pb-host read: one block per page, its served
 * path (`/`, `/about/`, `/404.html`) and then its Content-Security-Policy. Paths are exact, never wildcards, because
 * Netlify merges every rule that matches a request.
 */

export const HEADERS_PATH = '_headers';

/**
 * A text page's policy. Markdown images may come from any https host, and pages keep inline `<style>` and `style`
 * attributes. The renderer writes no `data:` URL (it refuses them in links and images), so none is allowed.
 */
const TEXT_POLICY: readonly [string, string][] = [
  ['default-src', "'none'"],
  ['script-src', "'self'"],
  ['style-src', "'self' 'unsafe-inline'"],
  ['img-src', "'self' https:"],
  ['font-src', "'self' https:"],
  ['media-src', "'self' https:"],
  ['connect-src', "'self'"],
  ['manifest-src', "'self'"],
  ['base-uri', "'self'"],
  ['form-action', "'self'"],
  ['frame-ancestors', "'self'"],
  ['object-src', "'none'"],
];

/**
 * A page's policy. A 3D scene's page also compiles the scene runtime's Wasm, makes `blob:` URLs of a model's embedded
 * textures, and fetches its model from the asset servers in `origins` when assets are linked rather than bundled.
 */
export function pagePolicy(scene: boolean, origins: readonly string[]): string {
  const extra: Record<string, string> = scene
    ? { 'script-src': " 'wasm-unsafe-eval'", 'img-src': ' blob:', 'connect-src': [' blob:', ...origins].join(' ') }
    : {};
  return [...TEXT_POLICY.map(([name, value]) => `${name} ${value}${extra[name] ?? ''}`), 'upgrade-insecure-requests'].join('; ');
}

/** The address a page file is served at: `about/index.html` at `/about/`, `404.html` at `/404.html`. */
export const servedPath = (path: string): string => `/${path.replace(/(?:^|(?<=\/))index\.html$/, '')}`;

/** The `_headers` file for the pages in `pages` (file paths), those in `scenes` with the 3D policy. */
export function headersFile(pages: readonly string[], scenes: ReadonlySet<string>, origins: readonly string[]): string {
  return pages.map((path) => `${servedPath(path)}\n  Content-Security-Policy: ${pagePolicy(scenes.has(path), origins)}\n`).join('');
}
