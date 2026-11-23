/**
 * A small Markdown renderer for post and project bodies.
 *
 * It covers what blog posts use: ATX headings (`#`), paragraphs with hard breaks, `*em*`,
 * `**strong**`, `~~strike~~`, `` `code` ``, links, images, `<https://…>` autolinks, bullet and
 * numbered lists (nested by indenting), `>` quotes, fenced code blocks and `---` rules.
 *
 * It is deliberately not a full CommonMark implementation, and it never passes HTML through:
 * every piece of source text is escaped, so a body can contain `<script>` and it is shown as
 * text. Link URLs go through `sanitizeUrl` (and get the base path); image URLs must be absolute
 * http(s) addresses, because images are not copied into the published site.
 */

import { escapeHtml, sanitizeUrl, withBasePath } from './escape.js';
import type { RenderWarning } from './types.js';

export interface MarkdownContext {
  /** Normalised base path (`''` or `/blog`), put in front of root-relative link URLs. */
  basePath: string;
  warn(warning: RenderWarning): void;
}

/** Quotes and lists nested deeper than this are flattened into text, to bound recursion. */
const MAX_NESTING = 20;

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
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

function renderBlocks(lines: readonly string[], depth: number, ctx: MarkdownContext): string {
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
      out.push(`<h${level}>${renderInline(heading[2] ?? '', ctx)}</h${level}>`);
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

/** Finds the `]` that closes the `[` at `open`, skipping code spans and escapes. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') i += 1;
    else if (char === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const end = text.indexOf(run, i + run.length);
      if (end !== -1) i = end + run.length - 1;
    } else if (char === '[') depth += 1;
    else if (char === ']' && --depth === 0) return i;
  }
  return -1;
}

/** Parses `(url "title")` at `open`. Returns the destination, title and the index after `)`. */
function linkDestination(text: string, open: number): { url: string; title: string | null; end: number } | null {
  if (text[open] !== '(') return null;
  let i = open + 1;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  let url = '';
  if (text[i] === '<') {
    const close = text.indexOf('>', i);
    if (close === -1) return null;
    url = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < text.length; i += 1) {
      const char = text[i]!;
      if (char === '\\') {
        i += 1;
        continue;
      }
      if (/\s/.test(char)) break;
      if (char === '(') depth += 1;
      else if (char === ')') {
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

/** Text of an image's alt attribute: the label with Markdown punctuation removed. */
function plainText(label: string): string {
  return label.replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/[*_~`]/g, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
}

/** Whether a `*`/`_`/`~` run at `index` can open (`side = 'open'`) or close emphasis. */
function flanking(text: string, index: number, length: number, side: 'open' | 'close'): boolean {
  const before = text[index - 1] ?? ' ';
  const after = text[index + length] ?? ' ';
  const char = text[index]!;
  if (side === 'open') {
    if (/\s/.test(after)) return false;
    return char !== '_' || !/[\p{L}\p{N}]/u.test(before);
  }
  if (/\s/.test(before)) return false;
  return char !== '_' || !/[\p{L}\p{N}]/u.test(after);
}

/** Finds the run that closes emphasis opened by `length` `char`s, or -1. */
function closingRun(text: string, from: number, char: string, length: number): number {
  for (let i = from; i < text.length; i += 1) {
    const current = text[i];
    if (current === '\\') {
      i += 1;
      continue;
    }
    if (current === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const end = text.indexOf(run, i + run.length);
      if (end !== -1) i = end + run.length - 1;
      continue;
    }
    if (current !== char) continue;
    const run = new RegExp(`^\\${char}+`).exec(text.slice(i))![0].length;
    if (run === length && flanking(text, i, run, 'close')) return i;
    i += run - 1;
  }
  return -1;
}

function link(url: string, ctx: MarkdownContext): string | null {
  const safe = sanitizeUrl(url);
  if (safe === null) {
    ctx.warn({ code: 'invalid-url', message: `A link to "${url.slice(0, 80)}" uses a disallowed scheme; only its text was kept.` });
    return null;
  }
  return withBasePath(safe, ctx.basePath);
}

function image(url: string, alt: string, title: string | null, ctx: MarkdownContext): string {
  const trimmed = url.trim();
  if (!ABSOLUTE_HTTP.test(trimmed) || sanitizeUrl(trimmed) === null) {
    ctx.warn({
      code: 'invalid-url',
      message: `The image "${trimmed.slice(0, 80)}" was left out: images must be absolute http(s) addresses.`,
    });
    return '';
  }
  const titleAttribute = title === null ? '' : ` title="${escapeHtml(title)}"`;
  return `<img src="${escapeHtml(trimmed)}" alt="${escapeHtml(alt)}"${titleAttribute} loading="lazy" decoding="async">`;
}

/** Renders inline Markdown. `inLink` stops links from nesting inside link text. */
function renderInline(text: string, ctx: MarkdownContext, inLink = false): string {
  let out = '';
  let plain = '';
  const flush = () => {
    out += escapeHtml(plain);
    plain = '';
  };

  for (let i = 0; i < text.length; ) {
    const char = text[i]!;

    if (char === '\\') {
      const next = text[i + 1];
      if (next === '\n') {
        flush();
        out += '<br>\n';
        i += 2;
        continue;
      }
      if (next !== undefined && PUNCTUATION.test(next)) {
        plain += next;
        i += 2;
        continue;
      }
    }

    if (char === '\n') {
      // Two or more trailing spaces before a newline make a hard break.
      const hard = / {2,}$/.test(plain);
      plain = plain.replace(/ +$/, '');
      flush();
      out += hard ? '<br>\n' : '\n';
      i += 1;
      continue;
    }

    if (char === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const end = text.indexOf(run, i + run.length);
      if (end !== -1 && text[end + run.length] !== '`') {
        flush();
        let code = text.slice(i + run.length, end).replace(/\n/g, ' ');
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
        out += `<code>${escapeHtml(code)}</code>`;
        i = end + run.length;
        continue;
      }
      plain += run;
      i += run.length;
      continue;
    }

    if ((char === '!' && text[i + 1] === '[') || (char === '[' && !inLink)) {
      const open = char === '!' ? i + 1 : i;
      const close = closingBracket(text, open);
      const destination = close === -1 ? null : linkDestination(text, close + 1);
      if (destination) {
        flush();
        const label = text.slice(open + 1, close);
        if (char === '!') {
          out += image(destination.url, plainText(label), destination.title, ctx);
        } else {
          const href = link(destination.url, ctx);
          const inner = renderInline(label, ctx, true);
          const titleAttribute = destination.title === null ? '' : ` title="${escapeHtml(destination.title)}"`;
          out += href === null ? inner : `<a href="${escapeHtml(href)}"${titleAttribute}>${inner}</a>`;
        }
        i = destination.end;
        continue;
      }
    }

    if (char === '<' && !inLink) {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(i));
      if (auto) {
        flush();
        const href = link(auto[1]!, ctx);
        out += href === null ? escapeHtml(auto[1]!) : `<a href="${escapeHtml(href)}">${escapeHtml(auto[1]!)}</a>`;
        i += auto[0].length;
        continue;
      }
    }

    if (char === '*' || char === '_' || char === '~') {
      const length = new RegExp(`^\\${char}+`).exec(text.slice(i))![0].length;
      const usable = char === '~' ? length === 2 : length <= 3;
      if (usable && flanking(text, i, length, 'open')) {
        const end = closingRun(text, i + length, char, length);
        if (end !== -1) {
          flush();
          const inner = renderInline(text.slice(i + length, end), ctx, inLink);
          out += char === '~'
            ? `<del>${inner}</del>`
            : length === 1
              ? `<em>${inner}</em>`
              : length === 2
                ? `<strong>${inner}</strong>`
                : `<em><strong>${inner}</strong></em>`;
          i = end + length;
          continue;
        }
      }
      plain += text.slice(i, i + length);
      i += length;
      continue;
    }

    plain += char;
    i += 1;
  }
  flush();
  return out;
}

/** Renders a Markdown body to HTML. Never throws; links and images it drops are reported through `ctx.warn`. */
export function renderMarkdown(source: string, ctx: MarkdownContext): string {
  if (typeof source !== 'string' || source.trim() === '') return '';
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  return renderBlocks(lines, 0, ctx);
}
