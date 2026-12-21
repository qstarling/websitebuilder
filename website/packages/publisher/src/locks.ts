/**
 * What publishing needs to know about locked blocks: whether a document has one, and the puzzle runtime's files
 * (`PublishOptions.puzzleRuntime`, from `@portfolio-blog/puzzle-runtime/files`).
 */
import { isRecord } from '@portfolio-blog/document/helpers';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import type { PublishedFile } from './types.js';

/** A runtime file: `assets/puzzle-<part>.<12 hex>.js`, named by its content like the asset pipeline's files. */
const RUNTIME_FILE = /^assets\/puzzle-[a-z]+\.[0-9a-f]{12}\.js$/;
const BOOT = 'assets/puzzle-boot.';

/** Whether the document has a locked block, so publishing needs the puzzle runtime. The CLI and the editor ask first. */
export function needsPuzzleRuntime(doc: SiteDocument): boolean {
  return Object.values(isRecord(doc.nodes) ? doc.nodes : {}).some((node) => isRecord(node) && node.type === 'locked');
}

/** The puzzle runtime's files and the one the pages link, its boot script. */
export interface PuzzleRuntime {
  files: PublishedFile[];
  boot: string;
}

/** Checks the runtime files the caller passed: hashed scripts under `assets/`, one of them the boot script. */
export function readPuzzleRuntime(files: readonly PublishedFile[]): PuzzleRuntime | string {
  const bad = files.find((file) => !RUNTIME_FILE.test(file.path));
  if (bad) return `"${bad.path}" is not a puzzle runtime file (assets/puzzle-<name>.<12 hex>.js).`;
  const boot = files.filter((file) => file.path.startsWith(BOOT));
  if (boot.length !== 1) return 'The puzzle runtime must have one boot script.';
  return { files: [...files], boot: boot[0]!.path };
}
