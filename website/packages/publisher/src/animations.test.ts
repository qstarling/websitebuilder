import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NodeAnimation, SiteDocument } from '@portfolio-blog/schema-ts';
import { MOTION_SCRIPT } from '@portfolio-blog/renderer';
import { MOTION_SCRIPT_PATH, publishSite } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

/** A site with a home and an about page; `animations` play on a heading on the home page, next to a button. */
function site(animations: NodeAnimation[]): SiteDocument {
  return {
    ...makeDoc({ home: '/', about: '/about' }, [
      node('title', 'heading', 'home', { properties: { text: 'Hi' }, animations }),
      node('menu', 'button', 'home', { order: 1, properties: { label: 'Menu' } }),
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
  it('names the motion script by its SHA-256, like the asset files', () => {
    const digest = createHash('sha256').update(MOTION_SCRIPT, 'utf8').digest('hex');
    expect(MOTION_SCRIPT_PATH).toBe(`assets/motion.${digest.slice(0, 12)}.js`);
  });

  it('writes the script, and loads it, only on pages with animations that need it', () => {
    const result = publishSite(site([{ timelineId: 'fade', trigger: 'in-view' }]));
    expect(result.ok).toBe(true);
    expect(fileOf(result, MOTION_SCRIPT_PATH)).toEqual({ path: MOTION_SCRIPT_PATH, content: MOTION_SCRIPT, contentType: 'text/javascript; charset=utf-8' });
    const home = fileOf(result, 'index.html')?.content as string;
    expect(home).toContain(`<script src="/${MOTION_SCRIPT_PATH}"></script>`);
    expect(fileOf(result, 'about/index.html')?.content).not.toMatch(/<script/i);
    // External and same-origin: there is no inline script for a Content Security Policy to allow. The one script
    // element is the motion script by its address, with nothing inside it, and no other start tag is left over.
    expect(scriptsIn(home)).toEqual([{ attributes: ` src="/${MOTION_SCRIPT_PATH}"`, content: '' }]);
    expect(home.match(/<script/gi)).toHaveLength(1);
  });

  it.each<[string, NodeAnimation]>([
    ['a click', { timelineId: 'fade', trigger: 'click', triggerNodeId: 'menu' }],
    ['a scroll play that falls back to playing in view', { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'view', range: 'entry' } }],
  ])('writes the script for %s', (_label, play) => {
    const result = publishSite(site([play]));
    expect(fileOf(result, MOTION_SCRIPT_PATH)?.content).toBe(MOTION_SCRIPT);
    expect(scriptsIn(fileOf(result, 'index.html')?.content as string)).toEqual([{ attributes: ` src="/${MOTION_SCRIPT_PATH}"`, content: '' }]);
  });

  it('ships no JavaScript for load, hover, focus and other scroll animations, which are plain CSS', () => {
    const result = publishSite(site([
      { timelineId: 'fade', trigger: 'load' },
      { timelineId: 'fade', trigger: 'hover' },
      { timelineId: 'fade', trigger: 'focus', triggerNodeId: 'menu' },
      { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'view' } },
      { timelineId: 'fade', trigger: 'scroll', scroll: { source: 'page' } },
    ]));
    expect(result.files.map((file) => file.path)).toEqual(['_headers', 'about/index.html', 'index.html']);
    const html = fileOf(result, 'index.html')?.content ?? '';
    expect(html).toContain('@keyframes pb-anim-fade');
    expect(html).toContain('@media screen and (prefers-reduced-motion: no-preference)');
    expect(html).not.toMatch(/<script/i);
  });

  it('puts the base path in front of the script address', () => {
    const result = publishSite(site([{ timelineId: 'fade', trigger: 'in-view' }]), { basePath: '/blog' });
    expect(fileOf(result, 'index.html')?.content).toContain(`<script src="/blog/${MOTION_SCRIPT_PATH}"></script>`);
  });

  it('reports a missing timeline as a warning on its page, and still publishes', () => {
    const result = publishSite(site([{ timelineId: 'gone', trigger: 'in-view' }]));
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({ code: 'missing-timeline', message: 'Animation references missing timeline "gone"; it was skipped.', nodeId: 'title', pageId: 'home' });
    expect(fileOf(result, MOTION_SCRIPT_PATH)).toBeUndefined();
  });

  it('refuses a page that would publish over the script', () => {
    const doc = makeDoc({ home: '/', clash: `/${MOTION_SCRIPT_PATH}` });
    const result = publishSite(doc);
    expect(result.ok).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(['path-conflict']);
  });
});
