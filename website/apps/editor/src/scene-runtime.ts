/**
 * The scene runtime's files for publishing (`PublishOptions.sceneRuntime`), imported only when the document shows a 3D
 * scene: they embed three.js and the Wasm, so they are a chunk of their own that other sites never download.
 */
import type { SiteDocument } from '@portfolio-blog/document';
import { needsSceneRuntime, type PublishOptions } from '@portfolio-blog/publisher';

export async function sceneRuntimeOptions(doc: SiteDocument): Promise<Pick<PublishOptions, 'sceneRuntime'>> {
  if (!needsSceneRuntime(doc)) return {};
  const { sceneRuntimeFiles } = await import('@portfolio-blog/scene-runtime/files');
  return { sceneRuntime: sceneRuntimeFiles() };
}
