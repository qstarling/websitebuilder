/**
 * The files a published site with locked content serves, for the publisher (`PublishOptions.puzzleRuntime`). Each is
 * named by the first 12 hex digits of its SHA-256, so it can be cached forever and a new build gets new names.
 *
 * - `assets/puzzle-boot.<h>.js`: under 2 KB, loaded as a module by every page with a locked block.
 * - `assets/puzzle-ui.<h>.js`: the board, the unlocking and the Markdown renderer, imported near a block.
 * - `assets/puzzle-<game>.<h>.js`: one game's rules each, imported by the puzzle for the game it shows. The chess
 *   rules bundle chess.js and carry its BSD-2-Clause licence at the top.
 *
 * None needs more than `script-src 'self'`: no inline script, no eval and no Wasm.
 */
import { PUZZLE_FILES } from './generated/runtime-files.js';

/** One runtime file: its path in the site, its content, and its type. */
export interface PuzzleRuntimeFile {
  path: string;
  content: string;
  contentType: string;
}

/** The boot script first, then the puzzle and each game's rules. */
export function puzzleRuntimeFiles(): PuzzleRuntimeFile[] {
  return PUZZLE_FILES.map((file) => ({ ...file, contentType: 'text/javascript; charset=utf-8' }));
}
