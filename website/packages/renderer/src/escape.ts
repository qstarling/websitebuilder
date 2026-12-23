/**
 * Escaping and URL checks. Every piece of document text that reaches HTML or CSS
 * goes through one of these, so a document (including imported JSON) cannot
 * break out of the markup or the stylesheet.
 */

import { trimTrailingSlashes } from '@portfolio-blog/document/helpers';

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML content or a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** Text with newlines kept as line breaks. */
export function multiline(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, '<br>');
}

/**
 * `value` as JSON for a `<script type="application/json">`, which a browser never runs: `<` (so no `</script>`) and
 * the line separators JSON allows but scripts once did not are escaped.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const VOID_ELEMENTS = new Set(['img', 'source']);

/** Builds an element. Attributes with an `undefined` value are left out. */
export function tag(name: string, attributes: Record<string, string | undefined>, inner = ''): string {
  let open = `<${name}`;
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) open += ` ${key}="${escapeHtml(value)}"`;
  }
  return VOID_ELEMENTS.has(name) ? `${open}>` : `${open}>${inner}</${name}>`;
}

/**
 * Escapes text for use inside a double-quoted CSS string, such as an attribute
 * selector value. `<` is escaped too, so `</style>` can never appear in output.
 */
export function escapeCssString(value: string): string {
  return value.replace(
    // eslint-disable-next-line no-control-regex
    /[\\"<>&\u0000-\u001f\u007f]/g,
    (char) => `\\${char.charCodeAt(0).toString(16)} `,
  );
}

/** The selector for a node's element: every element carries its node id in `data-node-id`. */
export const nodeSelector = (id: string): string => `[data-node-id="${escapeCssString(id)}"]`;

const ALLOWED_URL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

/**
 * Returns the URL if it is safe to put in `href`/`src`, otherwise `null`.
 * Relative URLs and `http`, `https`, `mailto` and `tel` are allowed; everything
 * else (`javascript:`, `data:`, `vbscript:`, ...) is rejected.
 */
export function sanitizeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  if (url === '') return null;

  // Browsers ignore tabs, newlines and other control characters inside the scheme
  // ("java\tscript:"), so check the URL with them removed.
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000- \u007f-\u009f]/g, '');
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  if (scheme && !ALLOWED_URL_SCHEMES.has((scheme[1] ?? '').toLowerCase())) return null;
  return url;
}

const BASE_SEGMENT = /^(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+$/;

/**
 * Normalises a base path such as `/blog` or `blog/` to `/blog`, or `''` for the domain root (`''` or `/`).
 * Each segment may use letters, digits, `-`, `.`, `_`, `~` and percent-escapes; `.` and `..` are not allowed.
 * Returns `null` for anything else, including full URLs, queries and fragments.
 */
export function normalizeBasePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '/') return '';
  let start = 0;
  while (start < trimmed.length && trimmed[start] === '/') start++;
  const segments = trimTrailingSlashes(trimmed.slice(start)).split('/');
  for (const segment of segments) {
    if (!BASE_SEGMENT.test(segment) || segment === '.' || segment === '..') return null;
  }
  return `/${segments.join('/')}`;
}

/**
 * Puts `basePath` in front of a root-relative URL (`/about` -> `/blog/about`), so a site hosted under a
 * subpath still links to its own pages and assets. Absolute URLs, protocol-relative URLs (`//cdn...`),
 * relative URLs, and fragment or query-only URLs are returned unchanged.
 */
export function withBasePath(url: string, basePath: string): string {
  if (basePath === '' || !url.startsWith('/')) return url;
  // Browsers read "//host" and "/\\host" as another host, so those are not paths on this site.
  if (url[1] === '/' || url[1] === '\\') return url;
  return `${basePath}${url}`;
}
