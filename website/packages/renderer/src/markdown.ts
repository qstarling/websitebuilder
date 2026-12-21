/**
 * A small Markdown renderer for post and project bodies.
 *
 * It covers what blog posts use: ATX headings (`#`), paragraphs with hard breaks, `*em*`,
 * `**strong**`, `~~strike~~`, `` `code` ``, links, images, `<https://…>` autolinks, bullet and
 * numbered lists (nested by indenting), `>` quotes, fenced code blocks and `---` rules.
 *
 * It is deliberately not a full CommonMark implementation, and it never passes HTML through:
 * every piece of source text is escaped, so a body can contain `<script>` and it is shown as
 * text. Link URLs go through `sanitizeUrl` (and get the base path). An image is either
 * `asset:<id>`, an image in the document's assets, shown as a responsive `<picture>` (and copied
 * into the site when assets are bundled), or an absolute http(s) address, which is not copied.
 */

import { ASSET_ID } from '@portfolio-blog/document/helpers';
import { COLUMN_IMAGE_SIZES, pictureHtml, type PictureSources } from './assets.js';
import { escapeHtml, sanitizeUrl, withBasePath } from './escape.js';
import type { RenderWarning } from './types.js';

export interface MarkdownContext {
  /** Normalised base path (`''` or `/blog`), put in front of root-relative link URLs. */
  basePath: string;
  warn(warning: RenderWarning): void;
  /**
   * The picture for an `asset:<id>` image: `missing` when there is no such asset, `not-image` when it is not an
   * image. Left out, every asset image is missing.
   */
  resolveAsset?: (id: string) => PictureSources | 'missing' | 'not-image';
  /** Told the destination of each image, as written, whether it is shown or left out. */
  image?: (url: string) => void;
  /** Leaves every image out, as locked content does: it is text only. */
  textOnly?: boolean;
}

/** What one render of a body shares: the context, and how many images it has met, to name them in warnings. */
interface BodyContext extends MarkdownContext {
  images: number;
}

/** Quotes and lists nested deeper than this are flattened into text, to bound recursion. */
const MAX_NESTING = 20;

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
// The optional closing `#`s are removed by `headingText`: a regex for them backtracks on long lines.
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const BULLET = /^( {0,3})([-*+])[ \t]+(.*)$/;
const NUMBERED = /^( {0,3})(\d{1,9})([.)])[ \t]+(.*)$/;
const BLANK = /^\s*$/;

const ABSOLUTE_HTTP = /^https?:\/\/[^\s]+$/i;

const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

// =============================================================================
// Blocks
// =============================================================================

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || BULLET.test(line) || NUMBERED.test(line);
}

const isSpaceOrTab = (char: string | undefined) => char === ' ' || char === '\t';

/** A heading's text without trailing spaces and the optional closing run of `#` (`## Title ##`). */
function headingText(raw: string): string {
  let end = raw.length;
  while (end > 0 && isSpaceOrTab(raw[end - 1])) end -= 1;
  let hashes = end;
  while (hashes > 0 && raw[hashes - 1] === '#') hashes -= 1;
  if (hashes < end && (hashes === 0 || isSpaceOrTab(raw[hashes - 1]))) {
    end = hashes;
    while (end > 0 && isSpaceOrTab(raw[end - 1])) end -= 1;
  }
  return raw.slice(0, end);
}

/** Removes up to `width` columns of leading spaces (a tab counts as four). */
function dedent(line: string, width: number): string {
  let removed = 0;
  let index = 0;
  while (index < line.length && removed < width) {
    if (line[index] === ' ') removed += 1;
    else if (line[index] === '\t') removed += 4;
    else break;
    index += 1;
  }
  return line.slice(index);
}

function indentOf(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4;
    else break;
  }
  return width;
}

interface ListMarker {
  ordered: boolean;
  /** The bullet character, or `.`/`)` after the number. Another marker starts a new list. */
  delimiter: string;
  start: number;
  /** Columns of the marker and the space after it: continuation lines are indented this far. */
  width: number;
  content: string;
}

function listMarker(line: string): ListMarker | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    const indent = bullet[1]!.length;
    return { ordered: false, delimiter: bullet[2]!, start: 1, width: indent + 2, content: bullet[3]! };
  }
  const numbered = NUMBERED.exec(line);
  if (numbered) {
    const indent = numbered[1]!.length;
    return {
      ordered: true,
      delimiter: numbered[3]!,
      start: Number(numbered[2]),
      width: indent + numbered[2]!.length + 2,
      content: numbered[4]!,
    };
  }
  return null;
}

function renderBlocks(lines: readonly string[], depth: number, ctx: BodyContext): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (BLANK.test(line)) {
      i += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const language = (fence[2] ?? '').replace(/[^\w+-]/g, '');
      const code: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closing = lines[i]!.trim();
        if (closing.startsWith(marker[0]!.repeat(marker.length)) && /^(`+|~+)$/.test(closing)) break;
        code.push(lines[i]!);
        i += 1;
      }
      i += 1; // the closing fence (or the end of the text)
      const body = code.length > 0 ? `${escapeHtml(code.join('\n'))}\n` : '';
      const attributes = language === '' ? '' : ` class="language-${escapeHtml(language)}"`;
      out.push(`<pre><code${attributes}>${body}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      out.push(`<h${level}>${renderInline(headingText(heading[2] ?? ''), ctx)}</h${level}>`);
      i += 1;
      continue;
    }

    if (RULE.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && !BLANK.test(lines[i]!)) {
        const match = QUOTE.exec(lines[i]!);
        // A line without `>` right after quoted text continues its paragraph ("lazy" continuation).
        if (!match && startsBlock(lines[i]!)) break;
        quoted.push(match ? match[1]! : lines[i]!);
        i += 1;
      }
      const inner = depth >= MAX_NESTING ? `<p>${renderInline(quoted.join('\n'), ctx)}</p>` : renderBlocks(quoted, depth + 1, ctx);
      out.push(`<blockquote>\n${inner}\n</blockquote>`);
      continue;
    }

    const first = listMarker(line);
    if (first) {
      const items: { lines: string[]; loose: boolean }[] = [];
      let loose = false;
      while (i < lines.length) {
        const marker = listMarker(lines[i]!);
        if (!marker || marker.ordered !== first.ordered || marker.delimiter !== first.delimiter) break;
        const item = { lines: [marker.content], loose: false };
        i += 1;
        while (i < lines.length) {
          const next = lines[i]!;
          if (BLANK.test(next)) {
            // A blank line ends the item unless the next line is indented into it.
            const following = lines[i + 1];
            if (following !== undefined && !BLANK.test(following) && indentOf(following) >= marker.width) {
              item.lines.push('');
              item.loose = true;
              i += 1;
              continue;
            }
            break;
          }
          if (indentOf(next) >= marker.width) {
            item.lines.push(dedent(next, marker.width));
          } else if (!startsBlock(next)) {
            item.lines.push(next.trimStart()); // lazy continuation of the item's paragraph
          } else {
            break;
          }
          i += 1;
        }
        items.push(item);
        // Blank lines between items make the list loose (each item's text in a <p>).
        if (i < lines.length && BLANK.test(lines[i]!)) {
          let j = i;
          while (j < lines.length && BLANK.test(lines[j]!)) j += 1;
          const after = j < lines.length ? listMarker(lines[j]!) : null;
          if (!after || after.ordered !== first.ordered || after.delimiter !== first.delimiter) break;
          loose = true;
          i = j;
        }
      }
      const tag = first.ordered ? 'ol' : 'ul';
      const start = first.ordered && first.start !== 1 ? ` start="${first.start}"` : '';
      const rendered = items.map((item) => {
        if (depth >= MAX_NESTING) return `<li>${renderInline(item.lines.join('\n'), ctx)}</li>`;
        const html = renderBlocks(item.lines, depth + 1, ctx);
        // A tight item's text is not wrapped in a paragraph.
        const tight = !loose && !item.loose ? html.replace(/^<p>([\s\S]*?)<\/p>(?=\n|$)/, '$1') : html;
        return `<li>${tight}</li>`;
      });
      out.push(`<${tag}${start}>\n${rendered.join('\n')}\n</${tag}>`);
      continue;
    }

    // A paragraph: lines up to a blank line or the start of another block.
    const paragraph: string[] = [];
    while (i < lines.length && !BLANK.test(lines[i]!) && (paragraph.length === 0 || !startsBlock(lines[i]!))) {
      paragraph.push(lines[i]!.trim() === '' ? '' : lines[i]!.replace(/^ {0,3}/, ''));
      i += 1;
    }
    out.push(`<p>${renderInline(paragraph.join('\n'), ctx)}</p>`);
  }
  return out.join('\n');
}

// =============================================================================
// Inline
// =============================================================================
//
// One pass over the text builds a linked list of pieces: text, finished HTML, and runs of `*`,
// `_` or `~` that may become emphasis. `[` and `![` go on a bracket stack; a `]` followed by a
// `(destination)` closes the nearest one. Emphasis is matched afterwards with a delimiter stack,
// as CommonMark describes, so no character is scanned more than a few times and the time is
// linear in the length of the text. (Searching ahead for each closer made a long paragraph of
// unmatched `[` or `*` quadratic, which froze the editor's preview.)

const WHITESPACE = /\s/;
const UNICODE_PUNCTUATION = /[\p{P}\p{S}]/u;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;
/** Parentheses nested deeper than this end a link destination, so a run of `(` is not rescanned. */
const MAX_URL_PARENS = 32;

interface Piece {
  prev: Piece | null;
  next: Piece | null;
  /**
   * `text` and `delimiter` are written escaped, `html` as it is. An `autolink` is written as a link,
   * or as its escaped text when it ends up inside another link's text.
   */
  kind: 'text' | 'html' | 'delimiter' | 'autolink';
  /** The text, the HTML, or what is left of a delimiter run. */
  value: string;
  /** For `html`: its text in an image's alt (a code span's code, an image's own alt). */
  alt: string;
  /** For `autolink`: the link. */
  link?: string;
  /**
   * For an image inside another image's brackets: its `missing-alt` warning, given once it is known to be shown (the
   * outer image, if it closes, takes its alt text and drops it).
   */
  missingAlt?: RenderWarning;
}

/** A run of `*`, `_` or `~` that can open or close emphasis, in the delimiter stack. */
interface Delimiter {
  piece: Piece;
  char: string;
  /** Characters still unused. */
  length: number;
  /** Characters in the run as written, for the "multiple of 3" rule. */
  original: number;
  canOpen: boolean;
  canClose: boolean;
  prev: Delimiter | null;
  next: Delimiter | null;
}

/** A `[` or `![` waiting for its `]`. */
interface Bracket {
  piece: Piece;
  image: boolean;
  /** Whether it or a bracket under it is an image's. */
  inImage: boolean;
  /** Push order: a link opener pushed before the last link closed is inactive (links do not nest). */
  seq: number;
  /** The top of the delimiter stack when it was pushed: emphasis inside the brackets stays inside. */
  delimiters: Delimiter | null;
  prev: Bracket | null;
}

function isWhitespace(char: string): boolean {
  return WHITESPACE.test(char);
}

function isPunctuation(char: string): boolean {
  return UNICODE_PUNCTUATION.test(char);
}

/** The character (a whole code point) before `index`, or a newline at the start. */
function charBefore(text: string, index: number): string {
  if (index <= 0) return '\n';
  const code = text.charCodeAt(index - 1);
  return code >= 0xdc00 && code <= 0xdfff && index >= 2 ? text.slice(index - 2, index) : text[index - 1]!;
}

/** The character (a whole code point) at `index`, or a newline at the end. */
function charAt(text: string, index: number): string {
  if (index >= text.length) return '\n';
  return String.fromCodePoint(text.codePointAt(index)!);
}

/** Whether the run `text[start, end)` can open and close emphasis (CommonMark's flanking rules). */
function delimiterSides(text: string, start: number, end: number, char: string): { canOpen: boolean; canClose: boolean } {
  const before = charBefore(text, start);
  const after = charAt(text, end);
  const spaceBefore = isWhitespace(before);
  const spaceAfter = isWhitespace(after);
  const punctBefore = isPunctuation(before);
  const punctAfter = isPunctuation(after);
  const left = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
  const right = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
  if (char === '_') return { canOpen: left && (!right || punctBefore), canClose: right && (!left || punctAfter) };
  return { canOpen: left, canClose: right };
}

/** Start positions of every run of backticks, by run length. */
function backtickRuns(text: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  for (let start = text.indexOf('`'); start !== -1; ) {
    let end = start;
    while (text[end] === '`') end += 1;
    const length = end - start;
    const list = runs.get(length);
    if (list) list.push(start);
    else runs.set(length, [start]);
    start = text.indexOf('`', end);
  }
  return runs;
}

/** The first value in sorted `list` that is at least `min`, or -1. */
function firstAtLeast(list: readonly number[], min: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (list[mid]! < min) low = mid + 1;
    else high = mid;
  }
  return low < list.length ? list[low]! : -1;
}

/** Parses `(url "title")` at `open`. Returns the destination, title and the index after `)`. */
function linkDestination(text: string, open: number): { url: string; title: string | null; end: number } | null {
  if (text[open] !== '(') return null;
  let i = open + 1;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  let url = '';
  if (text[i] === '<') {
    // `<…>` ends at the first `>`, and cannot hold a line break or another `<`.
    const start = i + 1;
    i = start;
    while (i < text.length && text[i] !== '>' && text[i] !== '<' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
    if (text[i] !== '>') return null;
    url = text.slice(start, i);
    i += 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < text.length; i += 1) {
      const char = text[i]!;
      if (char === '\\') {
        i += 1;
        continue;
      }
      if (isWhitespace(char)) break;
      if (char === '(') {
        depth += 1;
        if (depth > MAX_URL_PARENS) return null;
      } else if (char === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    url = text.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, '$1');
  }
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n') i += 1;
  let title: string | null = null;
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, i + 1);
    if (close === -1) return null;
    title = text.slice(i + 1, close);
    i = close + 1;
    while (text[i] === ' ' || text[i] === '\t') i += 1;
  }
  if (text[i] !== ')') return null;
  return { url, title, end: i + 1 };
}

function link(url: string, ctx: BodyContext): string | null {
  const safe = sanitizeUrl(url);
  if (safe === null) {
    ctx.warn({ code: 'invalid-url', message: `A link to "${url.slice(0, 80)}" uses a disallowed scheme; only its text was kept.` });
    return null;
  }
  return withBasePath(safe, ctx.basePath);
}

/** An `asset:` image as a `<picture>`, or nothing with a warning when the asset is missing or not an image. */
function assetImage(id: string, alt: string, title: string | null, ctx: BodyContext): string {
  const picture = ctx.resolveAsset?.(id) ?? 'missing';
  if (picture === 'missing') {
    ctx.warn({ code: 'missing-asset', message: `The image "asset:${id}" was left out: the site has no such asset.` });
    return '';
  }
  if (picture === 'not-image') {
    ctx.warn({ code: 'invalid-url', message: `The image "asset:${id}" was left out: that asset is not an image.` });
    return '';
  }
  return pictureHtml(picture, { alt, title: title ?? undefined }, COLUMN_IMAGE_SIZES);
}

function urlImage(url: string, alt: string, title: string | null, ctx: BodyContext): string {
  if (!ABSOLUTE_HTTP.test(url) || sanitizeUrl(url) === null) {
    ctx.warn({
      code: 'invalid-url',
      message: `The image "${url.slice(0, 80)}" was left out: images must be asset: images or absolute http(s) addresses.`,
    });
    return '';
  }
  const titleAttribute = title === null ? '' : ` title="${escapeHtml(title)}"`;
  return `<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}"${titleAttribute} loading="lazy" decoding="async">`;
}

/** An image, counted, and a `missing-alt` warning that names it when it is shown without alt text. */
function image(url: string, alt: string, title: string | null, ctx: BodyContext): { html: string; missingAlt?: RenderWarning } {
  ctx.images += 1;
  ctx.image?.(url);
  if (ctx.textOnly) return { html: '' };
  const trimmed = url.trim();
  // Only space after the id is let go: `< asset:x>` is not an asset image, as document's `markdownAssetIds` agrees,
  // which decides what is bundled and what an editor keeps.
  const id = url.trimEnd().match(/^asset:(.*)$/s)?.[1];
  const html = id !== undefined && ASSET_ID.test(id) ? assetImage(id, alt, title, ctx) : urlImage(trimmed, alt, title, ctx);
  if (html === '' || alt.trim() !== '') return { html };
  return { html, missingAlt: { code: 'missing-alt', message: `Image ${ctx.images} (${trimmed.slice(0, 80)}) has no alt text; describe it.`, body: true } };
}

/** Renders inline Markdown in time linear in the length of `text`. */
function renderInline(text: string, ctx: BodyContext): string {
  const head: Piece = { prev: null, next: null, kind: 'html', value: '', alt: '' };
  let tail = head;
  const append = (kind: Piece['kind'], value: string, alt = ''): Piece => {
    const piece: Piece = { prev: tail, next: null, kind, value, alt };
    tail.next = piece;
    tail = piece;
    return piece;
  };
  const insertAfter = (at: Piece, value: string) => {
    const piece: Piece = { prev: at, next: at.next, kind: 'html', value, alt: '' };
    if (at.next) at.next.prev = piece;
    else tail = piece;
    at.next = piece;
  };
  const insertBefore = (at: Piece, value: string) => insertAfter(at.prev!, value);

  let plain = '';
  const flush = () => {
    if (plain !== '') append('text', plain);
    plain = '';
  };

  let delimiters: Delimiter | null = null; // the top of the stack
  const removeDelimiter = (delimiter: Delimiter) => {
    if (delimiter.prev) delimiter.prev.next = delimiter.next;
    if (delimiter.next) delimiter.next.prev = delimiter.prev;
    if (delimiters === delimiter) delimiters = delimiter.prev;
  };

  /** Matches emphasis among the delimiters above `bottom`, then removes them from the stack. */
  const processEmphasis = (bottom: Delimiter | null) => {
    let closer: Delimiter | null = null;
    for (let delimiter = delimiters; delimiter !== bottom && delimiter !== null; delimiter = delimiter.prev) closer = delimiter;
    // Where the search for an opener stopped last time, per kind of closer, so it is not repeated.
    const openersBottom = new Map<string, Delimiter | null>();
    while (closer !== null) {
      if (!closer.canClose) {
        closer = closer.next;
        continue;
      }
      const key = `${closer.char}${closer.canOpen ? 1 : 0}${closer.original % 3}`;
      const floor = openersBottom.has(key) ? openersBottom.get(key)! : bottom;
      let opener = closer.prev;
      while (opener !== null && opener !== bottom && opener !== floor) {
        const multipleOfThree =
          closer.char !== '~' &&
          (opener.canClose || closer.canOpen) &&
          (opener.original + closer.original) % 3 === 0 &&
          !(opener.original % 3 === 0 && closer.original % 3 === 0);
        if (opener.char === closer.char && opener.canOpen && !multipleOfThree) break;
        opener = opener.prev;
      }
      if (opener !== null && opener !== bottom && opener !== floor) {
        const use = closer.char === '~' || (closer.length >= 2 && opener.length >= 2) ? 2 : 1;
        const name = closer.char === '~' ? 'del' : use === 2 ? 'strong' : 'em';
        opener.length -= use;
        closer.length -= use;
        opener.piece.value = opener.piece.value.slice(use);
        closer.piece.value = closer.piece.value.slice(use);
        insertAfter(opener.piece, `<${name}>`);
        insertBefore(closer.piece, `</${name}>`);
        // Runs between the two stay as text.
        opener.next = closer;
        closer.prev = opener;
        if (opener.length === 0) removeDelimiter(opener);
        if (closer.length === 0) {
          const next: Delimiter | null = closer.next;
          removeDelimiter(closer);
          closer = next;
        }
      } else {
        openersBottom.set(key, closer.prev);
        const next: Delimiter | null = closer.next;
        if (!closer.canOpen) removeDelimiter(closer);
        closer = next;
      }
    }
    if (bottom !== null) bottom.next = null;
    delimiters = bottom;
  };

  let brackets: Bracket | null = null;
  let bracketCount = 0;
  let linksClosedAt = 0;
  const pushBracket = (value: string, imageOpener: boolean) => {
    flush();
    brackets = {
      piece: append('text', value),
      image: imageOpener,
      inImage: imageOpener || brackets?.inImage === true,
      seq: bracketCount++,
      delimiters,
      prev: brackets,
    };
  };

  let backticks: Map<number, number[]> | null = null;

  let i = 0;
  while (i < text.length) {
    const char = text[i]!;

    if (char === '\\') {
      const next = text[i + 1];
      if (next === '\n') {
        flush();
        append('html', '<br>\n', '\n');
        i += 2;
        continue;
      }
      if (next !== undefined && PUNCTUATION.test(next)) {
        plain += next;
        i += 2;
        continue;
      }
      plain += char;
      i += 1;
      continue;
    }

    if (char === '\n') {
      // Two or more trailing spaces before a newline make a hard break.
      let spaces = 0;
      while (spaces < plain.length && plain[plain.length - 1 - spaces] === ' ') spaces += 1;
      plain = plain.slice(0, plain.length - spaces);
      flush();
      append('html', spaces >= 2 ? '<br>\n' : '\n', '\n');
      i += 1;
      continue;
    }

    if (char === '`') {
      let end = i;
      while (text[end] === '`') end += 1;
      const length = end - i;
      backticks ??= backtickRuns(text);
      // The closer is the next run of exactly as many backticks.
      const close = firstAtLeast(backticks.get(length) ?? [], end);
      if (close !== -1) {
        flush();
        let code = text.slice(end, close).replace(/\n/g, ' ');
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
        append('html', `<code>${escapeHtml(code)}</code>`, code);
        i = close + length;
        continue;
      }
      plain += text.slice(i, end);
      i = end;
      continue;
    }

    if (char === '!' && text[i + 1] === '[') {
      pushBracket('![', true);
      i += 2;
      continue;
    }

    if (char === '[') {
      pushBracket('[', false);
      i += 1;
      continue;
    }

    if (char === ']') {
      // `brackets` is set inside `pushBracket`, which narrowing does not see.
      const opener = brackets as Bracket | null;
      const active = opener !== null && (opener.image || opener.seq >= linksClosedAt);
      const destination = active ? linkDestination(text, i + 1) : null;
      if (opener === null || destination === null) {
        // Not a link: the `[` and `]` are text.
        if (opener !== null) brackets = opener.prev;
        plain += ']';
        i += 1;
        continue;
      }
      flush();
      processEmphasis(opener.delimiters);
      brackets = opener.prev;
      const start = opener.piece;
      if (opener.image) {
        let alt = '';
        for (let piece = start.next; piece !== null; piece = piece.next) alt += piece.kind === 'html' ? piece.alt : piece.value;
        const shown = image(destination.url, alt, destination.title, ctx);
        start.kind = 'html';
        start.value = shown.html;
        start.alt = alt;
        // Inside another image's brackets, the warning waits: that image may take this one's place.
        if (shown.missingAlt !== undefined && (brackets as Bracket | null)?.inImage === true) start.missingAlt = shown.missingAlt;
        else if (shown.missingAlt !== undefined) ctx.warn(shown.missingAlt);
        start.next = null;
        tail = start;
      } else {
        // A link's text cannot hold another link.
        for (let piece = start.next; piece !== null; piece = piece.next) if (piece.kind === 'autolink') piece.kind = 'text';
        const href = link(destination.url, ctx);
        start.kind = 'html';
        if (href === null) {
          start.value = '';
        } else {
          const titleAttribute = destination.title === null ? '' : ` title="${escapeHtml(destination.title)}"`;
          start.value = `<a href="${escapeHtml(href)}"${titleAttribute}>`;
          append('html', '</a>');
        }
        linksClosedAt = bracketCount;
      }
      i = destination.end;
      continue;
    }

    if (char === '<') {
      AUTOLINK.lastIndex = i;
      const auto = AUTOLINK.exec(text);
      if (auto) {
        flush();
        const href = link(auto[1]!, ctx);
        const piece = append(href === null ? 'text' : 'autolink', auto[1]!);
        if (href !== null) piece.link = `<a href="${escapeHtml(href)}">${escapeHtml(auto[1]!)}</a>`;
        i += auto[0].length;
        continue;
      }
    }

    if (char === '*' || char === '_' || char === '~') {
      let end = i;
      while (text[end] === char) end += 1;
      const length = end - i;
      const { canOpen, canClose } = delimiterSides(text, i, end, char);
      // Strikethrough is exactly two tildes.
      if ((canOpen || canClose) && (char !== '~' || length === 2)) {
        flush();
        const delimiter: Delimiter = {
          piece: append('delimiter', text.slice(i, end)),
          char,
          length,
          original: length,
          canOpen,
          canClose,
          prev: delimiters,
          next: null,
        };
        if (delimiters) delimiters.next = delimiter;
        delimiters = delimiter;
      } else {
        plain += text.slice(i, end);
      }
      i = end;
      continue;
    }

    plain += char;
    i += 1;
  }
  flush();
  processEmphasis(null);

  let out = '';
  for (let piece = head.next; piece !== null; piece = piece.next) {
    if (piece.missingAlt !== undefined) ctx.warn(piece.missingAlt);
    out += piece.kind === 'html' ? piece.value : piece.kind === 'autolink' ? piece.link! : escapeHtml(piece.value);
  }
  return out;
}

/** Renders a Markdown body to HTML. Never throws; links and images it drops are reported through `ctx.warn`. */
export function renderMarkdown(source: string, ctx: MarkdownContext): string {
  if (typeof source !== 'string' || source.trim() === '') return '';
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  return renderBlocks(lines, 0, { ...ctx, images: 0 });
}

/** The destination of every image in `source`, in order: what `renderMarkdown` reads as one, so none in code. */
export function markdownImageUrls(source: string): string[] {
  const urls: string[] = [];
  renderMarkdown(source, { basePath: '', warn() {}, image: (url) => urls.push(url) });
  return urls;
}

/**
 * The asset ids of the `asset:` images `renderMarkdown` shows in `source`, in order, without repeats: what it asks
 * `resolveAsset` for. Document's `markdownAssetIds` is a superset of this (the tests check it).
 */
export function markdownAssetIdsResolved(source: string): string[] {
  const ids = new Set<string>();
  renderMarkdown(source, { basePath: '', warn() {}, resolveAsset: (id) => {
    ids.add(id);
    return 'missing';
  } });
  return [...ids];
}
