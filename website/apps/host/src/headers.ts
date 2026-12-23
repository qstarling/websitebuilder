/**
 * The security headers of served sites. A deploy may carry a `_headers` file (the Netlify and Cloudflare Pages syntax,
 * which the publisher writes: one block per page, its served path then indented `Name: value` lines). The host reads
 * it when the deploy is finished, keeps only `Content-Security-Policy`, and stores each page's policy in the deploy
 * record. Every other header is dropped with a warning: a `Set-Cookie` for the parent sites domain, say, would reach
 * every other user's site. The file itself is never served.
 *
 * A page without a policy of its own (a deploy without `_headers`, a file it does not name, anything but HTML) gets
 * DEFAULT_CSP, which lets a 3D scene run: `--csp default` gives every page that one, and `--csp off` sends none.
 */

/** Where the Content-Security-Policy comes from: the deploy's `_headers`, the host default alone, or nowhere. */
export type CspMode = 'manifest' | 'default' | 'off';

export const CSP_MODES: readonly CspMode[] = ['manifest', 'default', 'off'];

/**
 * The host's policy, the publisher's policy of a 3D page with any https origin allowed for models, since a deploy
 * without `_headers` does not say which asset servers it links.
 */
export const DEFAULT_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' https: blob:; " +
  "font-src 'self' https:; media-src 'self' https:; connect-src 'self' https: blob:; manifest-src 'self'; base-uri 'self'; " +
  "form-action 'self'; frame-ancestors 'self'; object-src 'none'; upgrade-insecure-requests";

/** Headers every site response carries, besides nosniff and the referrer policy. */
export const SITE_HEADERS: Readonly<Record<string, string>> = {
  'X-Frame-Options': 'SAMEORIGIN',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

/** A page's own headers, as a deploy record keeps them. */
export interface PageHeaders {
  csp: string;
}

/** The largest `_headers` file read, and the longest policy kept. */
export const MAX_HEADERS_BYTES = 1 << 20;
const MAX_POLICY = 8192;
const MAX_WARNINGS = 20;

/**
 * `policy` for sites served over plain http: without `upgrade-insecure-requests`, which would send every request of
 * the page to an https address that does not answer, and with `http:` wherever it allows `https:`, so the asset
 * server of an http trial is reachable too.
 */
export function forHttp(policy: string): string {
  return policy
    .split(';')
    .map((part) => part.trim().replace(/(?<=\s)https:(?=\s|$)/gi, 'http: https:'))
    .filter((part) => part !== '' && part.toLowerCase() !== 'upgrade-insecure-requests')
    .join('; ');
}

/**
 * Reads a `_headers` file into per-file policies. `resolve` maps a rule's path (`/`, `/about/`, `/404.html`) to the
 * deploy's file, or undefined. Rules with wildcards or placeholders, for paths no file serves, or with headers other
 * than Content-Security-Policy are dropped, each with a warning.
 */
export function readHeadersFile(text: string, resolve: (path: string) => string | undefined): { headers: Record<string, PageHeaders>; warnings: string[] } {
  const headers: Record<string, PageHeaders> = Object.create(null) as Record<string, PageHeaders>;
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  /** The file the current rule is for; undefined while skipping a rule. */
  let file: string | undefined;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const where = `_headers line ${index + 1}`;
    if (!/^\s/.test(raw)) {
      file = undefined;
      if (!line.startsWith('/') || /[*:\s]/.test(line)) {
        warn(`${where}: only exact paths are used, not ${JSON.stringify(line.slice(0, 100))}.`);
        continue;
      }
      file = resolve(line);
      if (file === undefined) warn(`${where}: no file of the deploy is served at ${line.slice(0, 200)}.`);
      continue;
    }
    if (file === undefined) continue;
    const colon = line.indexOf(':');
    const name = (colon === -1 ? line : line.slice(0, colon)).trim();
    // A line without a colon has no value: never the name read as one.
    const value = colon === -1 ? '' : line.slice(colon + 1).trim();
    if (name.toLowerCase() !== 'content-security-policy') {
      warn(`${where}: the header ${JSON.stringify(name.slice(0, 100))} is not sent; the host takes only Content-Security-Policy from _headers.`);
    } else if (value === '' || value.length > MAX_POLICY || /[^\x20-\x7e]/.test(value)) {
      warn(`${where}: the Content-Security-Policy is empty, too long or not plain text, so the host's default is sent.`);
    } else if (headers[file] !== undefined) {
      warn(`${where}: ${file} has a Content-Security-Policy already; the first is kept.`);
    } else {
      headers[file] = { csp: value };
    }
  }
  if (warnings.length > MAX_WARNINGS) warnings.splice(MAX_WARNINGS, Infinity, `and ${warnings.length - MAX_WARNINGS} more.`);
  return { headers, warnings };
}
