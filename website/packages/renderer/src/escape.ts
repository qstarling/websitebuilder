/**
 * Escaping and URL checks. Every piece of document text that reaches HTML or CSS
 * goes through one of these, so a document (including imported JSON) cannot
 * break out of the markup or the stylesheet.
 */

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
