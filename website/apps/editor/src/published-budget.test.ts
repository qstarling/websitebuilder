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

const bytes = (content: string | Uint8Array) => (typeof content === 'string' ? Buffer.byteLength(content) : content.length);
const gzipped = (content: string | Uint8Array) => gzipSync(content).length;

describe('published page budgets', () => {
  const result = publishSite(fixtureSite());

  it('publishes the fixture site', () => {
    expect(result.errors).toEqual([]);
    expect(result.files.some((file) => file.path.endsWith('.js'))).toBe(true);
  });

  it('keeps each page, its CSS and its scripts within budget', () => {
    const report: Record<string, { bytes: number; gzip: number; css?: number }> = {};
    for (const file of result.files) {
      const entry: { bytes: number; gzip: number; css?: number } = { bytes: bytes(file.content), gzip: gzipped(file.content) };
      if (file.path.endsWith('.html')) {
        // The page's CSS is inline, in its <style> elements.
        const html = file.content as string;
        entry.css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].reduce((sum, match) => sum + Buffer.byteLength(match[1]!), 0);
      }
      report[file.path] = entry;
    }
    console.log(`published page sizes: ${JSON.stringify(report)}`);
    const pages = Object.entries(report).filter(([path]) => path.endsWith('.html'));
    const scripts = Object.entries(report).filter(([path]) => path.endsWith('.js'));
    for (const [path, size] of pages) {
      expect(size.bytes, path).toBeLessThanOrEqual(BUDGET.htmlBytes);
      expect(size.gzip, path).toBeLessThanOrEqual(BUDGET.htmlGzip);
      expect(size.css!, path).toBeLessThanOrEqual(BUDGET.cssBytes);
    }
    for (const [path, size] of scripts) expect(size.bytes, path).toBeLessThanOrEqual(BUDGET.scriptBytes);
  });
});

// Measured when set: the home page 3,471 bytes (1,264 gzipped) with 2,519 of CSS; the in-view script 646 bytes.
const BUDGET = { htmlBytes: 4_400, htmlGzip: 1_600, cssBytes: 3_200, scriptBytes: 800 };
