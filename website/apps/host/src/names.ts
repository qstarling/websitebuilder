import { domainToASCII } from 'node:url';

/**
 * The names the host accepts from clients: site names, deploy ids, content hashes and the paths of a site's files.
 * Everything a request names is checked here before it is used, and only site names and deploy ids (both plain
 * lowercase ASCII) ever become part of a path on disk. A site file's path is only ever a key in a deploy's manifest.
 */

/**
 * A site name is one DNS label, short enough that `<deploy id>--<site>` (a preview's host name) still fits in one:
 * lowercase letters, digits and single hyphens, starting and ending with a letter or digit.
 */
export const SITE_NAME = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,47}[a-z0-9]$|^[a-z0-9]$/;

/** Deploy ids: 12 characters of lowercase base32, from 60 random bits. */
export const DEPLOY_ID = /^[a-z2-7]{12}$/;

/** A file's content hash: a full SHA-256 in lowercase hex. */
export const SHA256 = /^[0-9a-f]{64}$/;

/** Joins a deploy id and a site name into the label of the deploy's preview host. */
export const PREVIEW_SEPARATOR = '--';

/** A DNS label of letters, digits and hyphens, 1 to 63 long, neither starting nor ending with a hyphen. */
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const MAX_PATH_LENGTH = 1024;
const MAX_SEGMENTS = 32;
const MAX_SEGMENT_LENGTH = 255;
/** Letters, digits and a few punctuation marks that need no escaping in a URL path or on any file system. */
const PATH_SEGMENT = /^[A-Za-z0-9._~@+-]+$/;

export const isSiteName = (value: unknown): value is string => typeof value === 'string' && SITE_NAME.test(value);
export const isDeployId = (value: unknown): value is string => typeof value === 'string' && DEPLOY_ID.test(value);
export const isSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);

/**
 * Whether `value` is a domain name as pb-api writes them in the domain map: lowercase A-labels, at least two, at most
 * 253 characters, no trailing dot, and a last label that is not a number (so not an IP address). The host has no IDN
 * mapping of its own; it only checks that every `xn--` label is valid Punycode, by Node's (WHATWG) conversion, which
 * gives back a valid name unchanged and refuses broken Punycode.
 */
export function isDomainName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253) return false;
  const labels = value.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => DOMAIN_LABEL.test(label) && (label.slice(2, 4) !== '--' || label.startsWith('xn--'))) &&
    !/^[0-9]+$/.test(labels.at(-1)!) &&
    domainToASCII(value) === value
  );
}

/**
 * Why `path` cannot be a file of a deployed site, or null when it can. A path is relative, uses `/` between
 * segments, and every segment is a plain name: no `.` or `..`, no empty segments (so no leading, trailing or doubled
 * slashes), no backslashes, colons, spaces, percent signs or control characters.
 */
export function sitePathProblem(path: unknown): string | null {
  if (typeof path !== 'string') return 'the path is not a string';
  if (path === '') return 'the path is empty';
  if (path.length > MAX_PATH_LENGTH) return `the path is longer than ${MAX_PATH_LENGTH} characters`;
  const segments = path.split('/');
  if (segments.length > MAX_SEGMENTS) return `the path is more than ${MAX_SEGMENTS} levels deep`;
  for (const segment of segments) {
    if (segment === '') return 'the path has an empty segment (a leading, trailing or doubled "/")';
    if (segment === '.' || segment === '..') return `the path has a "${segment}" segment`;
    if (segment.length > MAX_SEGMENT_LENGTH) return `a segment is longer than ${MAX_SEGMENT_LENGTH} characters`;
    if (!PATH_SEGMENT.test(segment)) return `"${segment}" has characters other than letters, digits and "._~@+-"`;
  }
  return null;
}
