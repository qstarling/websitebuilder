/** A JSON pointer (RFC 6901) to the value at `segments`, e.g. `/nodes/a~1b/id` for `['nodes', 'a/b', 'id']`. */
export const pointer = (...segments: string[]): string =>
  segments.map((segment) => '/' + segment.replace(/~/g, '~0').replace(/\//g, '~1')).join('');
