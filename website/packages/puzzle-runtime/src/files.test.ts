import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { brotliCompressSync, constants } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { puzzleRuntimeFiles } from './files.js';

const files = puzzleRuntimeFiles();
const file = (part: string) => files.find((f) => f.path.startsWith(`assets/puzzle-${part}.`))!;
const name = (part: string) => file(part).path.slice('assets/'.length);
const brotli = (content: string) => brotliCompressSync(Buffer.from(content), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;

describe('puzzle runtime files', () => {
  it('names every file by the first 12 hex digits of its SHA-256, the boot script first', () => {
    expect(files.map((f) => f.path.replace(/\.[0-9a-f]{12}\.js$/, ''))).toEqual(['assets/puzzle-boot', 'assets/puzzle-tictactoe', 'assets/puzzle-checkers', 'assets/puzzle-chess', 'assets/puzzle-ui']);
    for (const { path, content, contentType } of files) {
      expect(path).toContain(`.${createHash('sha256').update(content).digest('hex').slice(0, 12)}.js`);
      expect(contentType).toBe('text/javascript; charset=utf-8');
    }
  });

  it('chains them by name: the boot script imports the puzzle, the puzzle each game, and nothing else is imported', () => {
    expect(file('boot').content).toContain(`"./${name('ui')}"`);
    for (const game of ['tictactoe', 'checkers', 'chess']) expect(file('ui').content).toContain(`import("./${name(game)}")`);
    for (const { content } of files) expect(content).not.toMatch(/\bfrom\s*["']|\bimport\s*["']/);
    // Each game's rules are in its own file only.
    expect(file('ui').content).not.toContain('Jeff Hlywa');
  });

  it('needs no more than script-src \'self\': no eval, no Function, no Wasm, no inline script', () => {
    for (const { content } of files) expect(content).not.toMatch(/\beval\(|new Function|WebAssembly|innerHTML\s*=\s*[^;]*<script/);
  });

  it('carries chess.js\'s BSD-2-Clause licence in the file that bundles it', () => {
    const lock = createRequire(import.meta.url).resolve('@portfolio-blog/puzzle-lock');
    const licence = readFileSync(createRequire(lock).resolve('chess.js/LICENSE'), 'utf8').trim();
    expect(file('chess').content.startsWith('/*! chess.js 1.4.0 (https://github.com/jhlywa/chess.js), BSD-2-Clause:')).toBe(true);
    expect(file('chess').content).toContain(licence);
  });

  it('keeps within the size budgets', () => {
    const report = Object.fromEntries(['boot', 'tictactoe', 'checkers', 'chess', 'ui'].map((part) => [part, brotli(file(part).content)]));
    console.log(`puzzle runtime sizes (brotli): ${JSON.stringify(report)}`);
    expect(file('boot').content.length).toBeLessThanOrEqual(2 * 1024);
    expect(report.tictactoe).toBeLessThanOrEqual(1.5 * 1024);
    expect(report.checkers).toBeLessThanOrEqual(2 * 1024);
    expect(report.chess).toBeLessThanOrEqual(14 * 1024);
    expect(report.ui).toBeLessThanOrEqual(12 * 1024);
  });
});
