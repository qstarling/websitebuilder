import { describe, expect, it } from 'vitest';
import { FrontMatterError, MAX_FRONT_MATTER_LINES, emitFrontMatter, parseFrontMatter, type Fields } from './frontmatter.js';

const parse = (lines: string, body = '') => parseFrontMatter(`---\n${lines}---\n${body}`);

/** The line and message of the error reading `lines` gives. */
function refusal(lines: string): [number, string] {
  try {
    parse(lines);
  } catch (error) {
    if (error instanceof FrontMatterError) return [error.line, error.message];
    throw error;
  }
  throw new Error(`read: ${lines}`);
}

describe('parseFrontMatter', () => {
  it('reads plain, quoted and special scalars, and keeps everything else a string', () => {
    const { fields, keyLines } = parse(
      [
        'title: Hello: world?',
        'a: plain text # a comment',
        "b: 'it''s'",
        'c: "tab\\there \\u00e9\\x41\\U0001F600 \\"q\\" \\\\"',
        'd: null',
        'e: ~',
        'f: true',
        'g: FALSE',
        'h: no',
        'i: 2024',
        'j: 2026-01-05T09:00:00+01:00',
        '',
        '# a comment line',
      ].join('\n').replace('Hello: world?', '"Hello: world?"') + '\n',
    );
    expect(fields).toEqual({
      title: 'Hello: world?', a: 'plain text', b: "it's", c: 'tab\there éA😀 "q" \\', d: null, e: null, f: true, g: false,
      h: 'no', i: '2024', j: '2026-01-05T09:00:00+01:00',
    });
    expect(keyLines).toMatchObject({ title: 2, c: 5, j: 12 });
  });

  it('reads flow and block lists, one nested map, and empty values as null', () => {
    const { fields } = parse(
      'tags: [a, "b, c", \'d\', true]\nempty: []\nblock:\n  - one\n  -\n  - "two"\ncompact:\n- x\ncover:\n  url: "https://e.com/a.jpg"\n  alt:\n  decorative: true\nnothing:\n',
    );
    expect(fields).toEqual({
      tags: ['a', 'b, c', 'd', true], empty: [], block: ['one', null, 'two'], compact: ['x'],
      cover: { url: 'https://e.com/a.jpg', alt: null, decorative: true }, nothing: null,
    });
  });

  it('finds the body after the closing line and one empty line', () => {
    const text = '---\nid: x\n---\n\n\nbody\n---\nmore\n';
    expect(text.slice(parseFrontMatter(text).bodyStart)).toBe('\nbody\n---\nmore\n');
    expect(parseFrontMatter('---\nid: x\n---').bodyStart).toBe(13);
  });

  it.each([
    ['a: &anchor x\n', 2, 'anchors'],
    ['a: *alias\n', 2, 'aliases'],
    ['a: !!str x\n', 2, 'tags (!)'],
    ['a: |\n', 2, 'block scalars'],
    ['a: >\n', 2, 'block scalars'],
    ['a: {b: c}\n', 2, 'flow maps'],
    ['a: [b, [c]]\n', 2, 'cannot hold a list'],
    ['a: [b, {c}]\n', 2, 'flow maps'],
    ['a: [b, c d[e]]\n', 2, 'cannot hold a list'],
    ['a: [b, c\n', 2, 'not closed'],
    ['a: [b, ]\n', 2, 'cannot start a plain value'],
    ['a: [b,,c]\n', 2, 'cannot start a plain value'],
    ['a: @x\n', 2, 'cannot start a plain value'],
    ['a: - x\n', 2, 'cannot start a plain value'],
    ['a: "open\n', 2, 'not closed'],
    ['a: "bad \\q"\n', 2, 'not an escape'],
    ['a: "\\UFFFFFFFF"\n', 2, 'not a character'],
    ['a: "x" y\n', 2, 'unexpected "y"'],
    ['a: b: c\n', 2, 'holds ": "'],
    ['a: x\na: y\n', 3, 'given twice'],
    ['m:\n  a: x\n  a: y\n', 4, 'given twice'],
    ['a: x\n\tb: y\n', 3, 'tabs'],
    ['a: x\n  b: y\n', 3, 'unexpected indentation'],
    ['m:\n  a: x\n    b: y\n', 4, 'one level of nesting'],
    ['m:\n  a: [x]\n', 3, 'one level of nesting'],
    ['m:\n  a: x\n  - y\n', 4, 'cannot also be a list'],
    ['m:\n  - x\n  a: y\n', 4, 'expected "- value"'],
    ['m:\n  - [x]\n', 3, 'cannot hold a list'],
    ['m:\n  nope\n', 3, 'expected "key: value"'],
    ['"quoted key": x\n', 2, 'expected "key: value"'],
    ['...\n', 2, 'expected "key: value"'],
  ])('refuses %j at line %i', (lines, line, message) => {
    const [at, text] = refusal(lines);
    expect(at).toBe(line);
    expect(text).toContain(message);
  });

  it('refuses a file without front matter, an unclosed one, and an oversized one', () => {
    expect(() => parseFrontMatter('title: x\n')).toThrow('must start with a "---" line');
    expect(() => parseFrontMatter('---\ntitle: x\n')).toThrow('no closing "---" line');
    expect(refusal('a: x\n'.repeat(MAX_FRONT_MATTER_LINES + 1))).toEqual([MAX_FRONT_MATTER_LINES + 2, 'the front matter is longer than 200 lines']);
    expect(refusal(`a: "${'é'.repeat(9000)}"\n`)[1]).toContain('larger than 16 KiB');
  });

  it('refuses hostile input in linear time', () => {
    const start = performance.now();
    expect(refusal(`a: [${'x,'.repeat(7000)}x\n`)[1]).toContain('not closed');
    expect(refusal(`a: x${' :'.repeat(7000)}\n`)[1]).toContain('holds ": "');
    expect(() => parse(`a: "${'\\"'.repeat(5000)}\n`)).toThrow('not closed');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('emitFrontMatter', () => {
  it('writes double-quoted strings, flow lists and an indented map, which read back the same', () => {
    const fields: Fields = {
      id: 'post-1', title: 'Say "hi": #1 \\ no', route: '/blog/x', publishedAt: null, excerpt: 'line\nbreak\u2028\u0085\ufeff',
      tags: ['a', 'b, c'], coverImage: { assetId: 'img-1', alt: '', decorative: true },
    };
    const text = emitFrontMatter(fields);
    expect(text).toBe(
      'id: "post-1"\ntitle: "Say \\"hi\\": #1 \\\\ no"\nroute: "/blog/x"\npublishedAt: null\n' +
        'excerpt: "line\\nbreak\\u2028\\u0085\\ufeff"\ntags: ["a", "b, c"]\ncoverImage:\n  assetId: "img-1"\n  alt: ""\n  decorative: true\n',
    );
    expect(parse(text).fields).toEqual(fields);
  });

  it('round-trips every string, whatever it holds', () => {
    const strings = ['', ' ', "'", '"', '\\', '#', ': ', '- x', '[a]', '{a}', '&a', '*a', '!a', '|', '>', '%', '@', '`', 'null', '~',
      'true', 'no', '0x1F', '\0\x07\b\t\n\v\f\r\x1b', '😀', 'é\u00a0', '\ud800'];
    for (const value of strings) expect(parse(emitFrontMatter({ value })).fields.value).toBe(value);
  });
});
