/**
 * Size budgets for what a visitor downloads from a published site: the sample portfolio the editor starts with,
 * plus a page with every kind of animation trigger (which brings the motion script) and a vector. Each budget is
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
      ...(node.animations ? { animations: node.animations.map((play) => (play.triggerNodeId ? { ...play, triggerNodeId: `animated-${play.triggerNodeId}` } : play)) } : {}),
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
      if (path.endsWith('.js')) expect(typeof content === 'string' ? Buffer.byteLength(content) : content.length, path).toBeLessThanOrEqual(SCRIPT_BYTES);
      if (!path.endsWith('.html')) continue;
      const html = content as string;
      const budget = path === 'animated/index.html' ? ANIMATED_BUDGET : BUDGET;
      // The page's CSS is inline, in its <style> elements.
      const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].reduce((sum, match) => sum + Buffer.byteLength(match[1]!), 0);
      expect(Buffer.byteLength(html), path).toBeLessThanOrEqual(budget.htmlBytes);
      expect(gzipSync(html).length, path).toBeLessThanOrEqual(budget.htmlGzip);
      expect(css, path).toBeLessThanOrEqual(budget.cssBytes);
    }
  });
});

// Measured when set: the home page 3,471 bytes (1,264 gzipped) with 2,519 of CSS. Raised in W7a by what the sample's
// site header and footer measured (2,126 bytes, 601 gzipped, 1,661 of CSS), for a home page of 5,597 (1,865) with 4,180.
const BUDGET = { htmlBytes: 6_600, htmlGzip: 2_250, cssBytes: 4_900 };
// The animated test page plays every kind of trigger, stagger and source, so it has a budget of its own. Measured
// when set (W3a): 8,167 bytes (1,700 gzipped) with 6,333 of CSS; raised in W7a by the header and footer as above, for
// 10,457 (2,336) with 7,994.
const ANIMATED_BUDGET = { htmlBytes: 12_300, htmlGzip: 2_750, cssBytes: 9_600 };
// The motion script measured 1,182 bytes; the renderer's own test caps it at 1,500.
const SCRIPT_BYTES = 1_500;
