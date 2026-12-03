/**
 * Size budgets for what a visitor downloads from a published site: the sample portfolio the editor starts with,
 * plus a page with every kind of animation trigger (which brings the in-view script) and a vector. Each budget is
 * what the files measured when it was set, with room to grow by about a quarter; a change that needs more should
 * say so by raising it here. The scene runtime's files have their budgets in packages/scene-runtime/src/files.test.ts,
 * and the editor's own chunks in editor.build.browser.test.ts.
 */
import { gzipSync } from 'node:zlib';
import { publishSite } from '@portfolio-blog/publisher';
import { describe, expect, it } from 'vitest';
import { makeStarterDocument } from './starter-documents';
import { animatedPage } from './test-documents';

/** The sample portfolio with the animated test page added at /animated. */
function fixtureSite() {
  const doc = makeStarterDocument();
  const animated = animatedPage();
  doc.pages.animated = { ...animated.pages.home!, id: 'animated', route: '/animated' };
  for (const node of Object.values(animated.nodes)) {
    doc.nodes[`animated-${node.id}`] = {
      ...node,
      id: `animated-${node.id}`,
      parentId: node.parentId === 'home' ? 'animated' : node.parentId && `animated-${node.parentId}`,
    };
  }
  doc.animations = { ...doc.animations, ...animated.animations };
  return doc;
}

describe('published page budgets', () => {
  const result = publishSite(fixtureSite());

  it('publishes the fixture site', () => {
    expect(result.errors).toEqual([]);
    expect(result.files.some((file) => file.path.endsWith('.js'))).toBe(true);
  });

  it('keeps each page, its CSS and its scripts within budget', () => {
    for (const { path, content } of result.files) {
      if (path.endsWith('.js')) expect(typeof content === 'string' ? Buffer.byteLength(content) : content.length, path).toBeLessThanOrEqual(BUDGET.scriptBytes);
      if (!path.endsWith('.html')) continue;
      const html = content as string;
      expect(Buffer.byteLength(html), path).toBeLessThanOrEqual(BUDGET.htmlBytes);
      expect(gzipSync(html).length, path).toBeLessThanOrEqual(BUDGET.htmlGzip);
      // The page's CSS is inline, in its <style> elements.
      const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].reduce((sum, match) => sum + Buffer.byteLength(match[1]!), 0);
      expect(css, path).toBeLessThanOrEqual(BUDGET.cssBytes);
    }
  });
});

// Measured when set: the home page 3,471 bytes (1,264 gzipped) with 2,519 of CSS; the in-view script 646 bytes.
const BUDGET = { htmlBytes: 4_400, htmlGzip: 1_600, cssBytes: 3_200, scriptBytes: 800 };
