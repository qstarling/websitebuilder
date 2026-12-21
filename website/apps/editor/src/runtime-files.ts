/**
 * The runtimes' files for publishing (`PublishOptions.sceneRuntime` and `puzzleRuntime`), each imported only when the
 * document needs it: the scene runtime embeds three.js and the Wasm, the puzzle runtime the games' rules, so each is a
 * chunk of its own that other sites never download.
 */
import type { SiteDocument } from '@portfolio-blog/document';
import { needsPuzzleRuntime, needsSceneRuntime, type PublishOptions } from '@portfolio-blog/publisher';

export async function runtimeOptions(doc: SiteDocument): Promise<Pick<PublishOptions, 'sceneRuntime' | 'puzzleRuntime'>> {
  const [scene, puzzle] = await Promise.all([
    needsSceneRuntime(doc) ? import('@portfolio-blog/scene-runtime/files') : undefined,
    needsPuzzleRuntime(doc) ? import('@portfolio-blog/puzzle-runtime/files') : undefined,
  ]);
  return { ...(scene ? { sceneRuntime: scene.sceneRuntimeFiles() } : {}), ...(puzzle ? { puzzleRuntime: puzzle.puzzleRuntimeFiles() } : {}) };
}
