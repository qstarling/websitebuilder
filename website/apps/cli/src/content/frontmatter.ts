/**
 * @fileoverview The front matter of a content file: a strict subset of YAML 1.2, written and read here so that no
 * YAML library (and none of its aliases, tags or type guessing) is needed.
 *
 * Read: plain, single- and double-quoted scalars on one line; `null`, `~`, `true` and `false` (every other plain
 * value is a string, so `no` stays "no" and `2024` stays "2024"); flow (`[a, b]`) and block (`- a`) sequences of
 * scalars; one level of nested map; `#` comments. Anything else (anchors, aliases, tags, block scalars, flow maps,
 * tabs as indentation, duplicate keys) is refused with its line, and the front matter is at most 16 KiB and 200 lines.
 * Every regex is linear, so a hostile file costs at most its size.
 *
 * Written: keys in the caller's order, every string as a JSON-style double-quoted scalar (valid YAML, never
 * mis-typed), lists in flow style, and a map as indented lines.
 */

export type Scalar = string | boolean | null;
export type Value = Scalar | Scalar[] | { [key: string]: Scalar };
export type Fields = Record<string, Value>;

export const MAX_FRONT_MATTER_BYTES = 16 * 1024;
export const MAX_FRONT_MATTER_LINES = 200;

/** A front matter that cannot be read; `line` is 1-based, in the whole file. */
export class FrontMatterError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message);
  }
}

export interface FrontMatter {
  fields: Fields;
  /** The line of each top-level key. */
  keyLines: Record<string, number>;
  /** Where the body starts in the text: after the closing `---` line and one empty line. */
  bodyStart: number;
}

/** Characters a double-quoted scalar writes as `\uXXXX` beyond what JSON escapes: C1 controls, line separators, BOM. */
const UNPRINTABLE = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

function emitScalar(value: Scalar): string {
  if (typeof value !== 'string') return String(value);
  return JSON.stringify(value).replace(UNPRINTABLE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The front matter's lines (without the `---` around them), one `key: value` per field, in `fields`' order. */
export function emitFrontMatter(fields: Fields): string {
  let out = '';
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) out += `${key}: [${value.map(emitScalar).join(', ')}]\n`;
    else if (value !== null && typeof value === 'object') {
      out += `${key}:\n`;
      for (const [inner, scalar] of Object.entries(value)) out += `  ${inner}: ${emitScalar(scalar)}\n`;
    } else out += `${key}: ${emitScalar(value)}\n`;
  }
  return out;
}

const KEY = /^([A-Za-z_][A-Za-z0-9_-]*)[ ]*:(?:[ ]+(.*))?$/;
const ITEM = /^-(?:[ ]+(.*))?$/;
const DOUBLE = /"((?:[^"\\]|\\.)*)"/y;
const SINGLE = /'((?:[^']|'')*)'/y;
const ESCAPE = /\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([\s\S]))/g;
const ESCAPES: Record<string, string> = {
  '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ',
  '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029',
};
const INDICATOR: Record<string, string> = {
  '&': 'anchors (&) are not supported',
  '*': 'aliases (*) are not supported',
  '!': 'tags (!) are not supported',
  '|': 'block scalars (|) are not supported; write the text in the body or as one quoted line',
  '>': 'block scalars (>) are not supported; write the text in the body or as one quoted line',
  '{': 'flow maps ({}) are not supported; write the map as indented lines',
  '[': 'a list cannot hold a list',
};
/** Characters YAML reserves at the start of a plain value. */
const RESERVED_START = /^(?:[,\]}%@`]|[-?:](?:\s|$))/;

function decodeDouble(text: string, line: number): string {
  return text.replace(ESCAPE, (_, hex2?: string, hex4?: string, hex8?: string, char?: string) => {
    if (hex4 !== undefined) return String.fromCharCode(parseInt(hex4, 16));
    const code = parseInt(hex2 ?? hex8 ?? '', 16);
    if (!Number.isNaN(code)) {
      if (code > 0x10ffff) throw new FrontMatterError(line, `\\U${hex8} is not a character`);
      return String.fromCodePoint(code);
    }
    const decoded = ESCAPES[char!];
    if (decoded === undefined) throw new FrontMatterError(line, `"\\${char}" is not an escape YAML knows`);
    return decoded;
  });
}

const plainValue = (text: string): Scalar =>
  /^(?:null|Null|NULL|~)$/.test(text) ? null : /^(?:true|True|TRUE)$/.test(text) ? true : /^(?:false|False|FALSE)$/.test(text) ? false : text;

/** Reads one scalar at `at`; in a flow list it ends at `,` or `]`. Returns it and where reading stopped. */
function scalar(text: string, at: number, line: number, flow: boolean): [Scalar, number] {
  const first = text[at] ?? '';
  for (const [quote, regex] of [['"', DOUBLE], ["'", SINGLE]] as const) {
    if (first !== quote) continue;
    regex.lastIndex = at;
    const match = regex.exec(text);
    if (!match) throw new FrontMatterError(line, 'a quoted value is not closed (quoted values stay on one line)');
    const inner = match[1]!;
    return [quote === '"' ? decodeDouble(inner, line) : inner.replace(/''/g, "'"), regex.lastIndex];
  }
  if (INDICATOR[first]) throw new FrontMatterError(line, INDICATOR[first]);
  if (RESERVED_START.test(text.slice(at, at + 2))) throw new FrontMatterError(line, `"${first}" cannot start a plain value; quote it`);
  // A comment ends it, and in a list so do `,` and `]`: scanning only up to the nearest keeps a list linear.
  const stop = flow ? /[,\]]|\s#/g : /\s#/g;
  stop.lastIndex = at;
  const end = stop.exec(text)?.index ?? text.length;
  const plain = text.slice(at, end).trim();
  if (plain === '') throw new FrontMatterError(line, 'a list item is empty');
  if (/:(?:\s|$)/.test(plain)) throw new FrontMatterError(line, `"${plain}" holds ": "; quote it`);
  if (flow && /[[{]/.test(plain)) throw new FrontMatterError(line, INDICATOR['[']!);
  return [plainValue(plain), end];
}

/** Throws unless only spaces and a comment are left after `at`. */
function expectEnd(text: string, at: number, line: number): void {
  if (!/^(?:\s+#.*|\s*)$/.test(text.slice(at))) throw new FrontMatterError(line, `unexpected "${text.slice(at).trim()}" after the value`);
}

/** A flow list, `[a, "b"]`, starting at `[`. */
function flowList(text: string, line: number): Scalar[] {
  const items: Scalar[] = [];
  let at = 1;
  const skip = () => {
    while (text[at] === ' ') at += 1;
  };
  skip();
  if (text[at] === ']') {
    expectEnd(text, at + 1, line);
    return items;
  }
  for (;;) {
    skip();
    const [value, next] = scalar(text, at, line, true);
    items.push(value);
    at = next;
    skip();
    const sep = text[at];
    at += 1;
    if (sep === ']') break;
    if (sep !== ',') throw new FrontMatterError(line, 'a list is not closed with "]" (lists stay on one line)');
  }
  expectEnd(text, at, line);
  return items;
}

/** The value after `key:` on its line, or undefined when it is on the following, indented lines. */
function inlineValue(text: string, line: number): Scalar | Scalar[] | undefined {
  if (text === '' || text.startsWith('#')) return undefined;
  if (text.startsWith('[')) return flowList(text, line);
  const [value, end] = scalar(text, 0, line, false);
  expectEnd(text, end, line);
  return value;
}

/** Sets `record[key]` as an own property, so that a key such as `__proto__` is a key like any other. */
function put<T, V extends T>(record: Record<string, T>, key: string, value: V): V {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
  return value;
}

function setOnce<T>(record: Record<string, T>, key: string, value: T, line: number): void {
  if (Object.hasOwn(record, key)) throw new FrontMatterError(line, `"${key}" is given twice`);
  put(record, key, value);
}

/** The lines between the `---` lines, and where the body starts. */
function frontMatterLines(text: string): { lines: string[]; bodyStart: number } {
  if (!text.startsWith('---\n')) throw new FrontMatterError(1, 'the file must start with a "---" line, then the front matter');
  const lines: string[] = [];
  let offset = 4;
  for (;;) {
    const end = text.indexOf('\n', offset);
    const line = text.slice(offset, end === -1 ? undefined : end);
    offset = end === -1 ? text.length : end + 1;
    if (line === '---') break;
    if (end === -1) throw new FrontMatterError(lines.length + 2, 'the front matter has no closing "---" line');
    lines.push(line);
    if (lines.length > MAX_FRONT_MATTER_LINES) {
      throw new FrontMatterError(lines.length + 1, `the front matter is longer than ${MAX_FRONT_MATTER_LINES} lines`);
    }
  }
  if (new TextEncoder().encode(text.slice(0, offset)).length > MAX_FRONT_MATTER_BYTES + 8) {
    throw new FrontMatterError(1, `the front matter is larger than ${MAX_FRONT_MATTER_BYTES / 1024} KiB`);
  }
  return { lines, bodyStart: text.startsWith('\n', offset) ? offset + 1 : offset };
}

/** Reads the front matter at the start of `text` (LF line ends, no BOM). */
export function parseFrontMatter(text: string): FrontMatter {
  const { lines, bodyStart } = frontMatterLines(text);
  const fields: Fields = {};
  const keyLines: Record<string, number> = {};
  /** The key whose value is on the following lines, and their indentation once known. */
  let open: { key: string; indent?: string; list?: Scalar[]; map?: Record<string, Scalar> } | null = null;
  for (const [index, raw] of lines.entries()) {
    const line = index + 2;
    if (/^\s*(?:#.*)?$/.test(raw)) continue;
    const indent = /^[ \t]*/.exec(raw)![0];
    if (indent.includes('\t')) throw new FrontMatterError(line, 'tabs cannot indent YAML; use spaces');
    const text = raw.slice(indent.length);
    const item = ITEM.exec(text);
    if (indent === '' && !(item && open && !open.map)) {
      const match = KEY.exec(text);
      if (!match) throw new FrontMatterError(line, 'expected "key: value"');
      const value = inlineValue(match[2]?.trim() ?? '', line);
      setOnce<Value>(fields, match[1]!, value ?? null, line);
      put(keyLines, match[1]!, line);
      open = value === undefined ? { key: match[1]! } : null;
      continue;
    }
    if (!open) throw new FrontMatterError(line, 'unexpected indentation');
    if ((open.indent ??= indent) !== indent) throw new FrontMatterError(line, 'only one level of nesting is supported, indented alike');
    if (item) {
      if (open.map) throw new FrontMatterError(line, 'a map cannot also be a list');
      const value = inlineValue(item[1]?.trim() ?? '', line);
      if (Array.isArray(value)) throw new FrontMatterError(line, INDICATOR['[']!);
      open.list ??= put(fields, open.key, []);
      open.list.push(value ?? null);
      continue;
    }
    const match = KEY.exec(text);
    if (!match || open.list) throw new FrontMatterError(line, open.list ? 'expected "- value"' : 'expected "key: value"');
    const value = inlineValue(match[2]?.trim() ?? '', line);
    if (Array.isArray(value)) throw new FrontMatterError(line, 'only one level of nesting is supported');
    open.map ??= put(fields, open.key, {});
    setOnce(open.map, match[1]!, value ?? null, line);
  }
  return { fields, keyLines, bodyStart };
}
