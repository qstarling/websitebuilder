import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NodeAnimation, SiteDocument } from '@portfolio-blog/schema-ts';
import { IN_VIEW_SCRIPT } from '@portfolio-blog/renderer';
import { IN_VIEW_SCRIPT_PATH, publishSite } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

/** A site with a home and an about page; `animations` play on a heading on the home page. */
function site(animations: NodeAnimation[]): SiteDocument {
  return {
    ...makeDoc({ home: '/', about: '/about' }, [
      node('title', 'heading', 'home', { properties: { text: 'Hi' }, animations }),
      node('copy', 'text', 'about', { properties: { text: 'About' } }),
    ]),
    animations: { fade: { id: 'fade', type: 'fade', keyframes: [{ time: 0, properties: {} }] } },
  };
}

const fileOf = (result: ReturnType<typeof publishSite>, path: string) => result.files.find((file) => file.path === path);

/**
 * Every script element in `html`, as its start tag and its content. Tag names are case-insensitive in HTML, so this
 * finds `<SCRIPT>` too, and it reads each start tag up to its `>` and each element up to its end tag.
 */
const scriptsIn = (html: string) => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi)].map(([, attributes, content]) => ({ attributes, content }));

describe('publishSite: animations', () => {
  it('names the in-view script by its SHA-256, like the asset files', () => {
    const digest = createHash('sha256').update(IN_VIEW_SCRIPT, 'utf8').digest('hex');
    expect(IN_VIEW_SCRIPT_PATH).toBe(`assets/in-view.${digest.slice(0, 12)}.js`);
  });

  it('writes the script, and loads it, only on pages with in-view animations', () => {
    const result = publishSite(site([{ timelineId: 'fade', trigger: 'in-view' }]));
    expect(result.ok).toBe(true);
    expect(fileOf(result, IN_VIEW_SCRIPT_PATH)).toEqual({ path: IN_VIEW_SCRIPT_PATH, content: IN_VIEW_SCRIPT, contentType: 'text/javascript; charset=utf-8' });
    const home = fileOf(result, 'index.html')?.content as string;
    expect(home).toContain(`<script src="/${IN_VIEW_SCRIPT_PATH}"></script>`);
    expect(fileOf(result, 'about/index.html')?.content).not.toMatch(/<script/i);
    // External and same-origin: there is no inline script for a Content Security Policy to allow. The one script
    // element is the in-view script by its address, with nothing inside it, and no other start tag is left over.
    expect(scriptsIn(home)).toEqual([{ attributes: ` src="/${IN_VIEW_SCRIPT_PATH}"`, content: '' }]);
    expect(home.match(/<script/gi)).toHaveLength(1);
  });

  it('ships no JavaScript for load and hover animations, which are plain CSS', () => {
    const result = publishSite(site([{ timelineId: 'fade', trigger: 'load' }, { timelineId: 'fade', trigger: 'hover' }]));
    expect(result.files.map((file) => file.path)).toEqual(['about/index.html', 'index.html']);
    const html = fileOf(result, 'index.html')?.content ?? '';
    expect(html).toContain('@keyframes pb-anim-fade');
    expect(html).toContain('@media screen and (prefers-reduced-motion: no-preference)');
    expect(html).not.toMatch(/<script/i);
  });

  it('puts the base path in front of the script address', () => {
    const result = publishSite(site([{ timelineId: 'fade', trigger: 'in-view' }]), { basePath: '/blog' });
    expect(fileOf(result, 'index.html')?.content).toContain(`<script src="/blog/${IN_VIEW_SCRIPT_PATH}"></script>`);
  });

  it('reports a missing timeline as a warning on its page, and still publishes', () => {
    const result = publishSite(site([{ timelineId: 'gone', trigger: 'in-view' }]));
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({ code: 'missing-timeline', message: 'Animation references missing timeline "gone"; it was skipped.', nodeId: 'title', pageId: 'home' });
    expect(fileOf(result, IN_VIEW_SCRIPT_PATH)).toBeUndefined();
  });

  it('refuses a page that would publish over the script', () => {
    const doc = makeDoc({ home: '/', clash: `/${IN_VIEW_SCRIPT_PATH}` });
    const result = publishSite(doc);
    expect(result.ok).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(['path-conflict']);
  });
});
