import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { describe, expect, it } from 'vitest';
import { needsPuzzleRuntime, publishSite, type PublishedFile } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);
const js = 'text/javascript; charset=utf-8';

const runtime: PublishedFile[] = [
  { path: 'assets/puzzle-boot.0123456789ab.js', content: 'boot', contentType: js },
  { path: 'assets/puzzle-ui.0123456789ac.js', content: 'ui', contentType: js },
  { path: 'assets/puzzle-chess.0123456789ad.js', content: 'chess', contentType: js },
];

const lock = {
  v: 1, game: 'chess', mode: 'hidden-start', secret: 'none', kdf: { alg: 'PBKDF2-SHA256', iter: 300000 },
  salt: 'VVVVVVVVVVVVVVVVVVVVVQ', plies: 1, content: { iv: 'AQIDBAUGBwgJCgsM', ct: 'CIPHERTEXT' },
};

function lockDoc(): SiteDocument {
  return makeDoc({ home: '/', about: '/about' }, [node('l', 'locked', 'home', { properties: { label: 'Members', teaser: 'Public.', lock } })]);
}

const text = (result: ReturnType<typeof publishSite>, path: string) => result.files.find((file) => file.path === path)?.content as string;

describe('publishing locked content', () => {
  it('writes the puzzle runtime and links its boot script from the pages with a lock, behind the base path', () => {
    const result = publishSite(lockDoc(), { puzzleRuntime: runtime, basePath: '/site' });
    expect(result.ok).toBe(true);
    expect(result.files.map((file) => file.path)).toEqual([
      'about/index.html',
      'assets/puzzle-boot.0123456789ab.js',
      'assets/puzzle-chess.0123456789ad.js',
      'assets/puzzle-ui.0123456789ac.js',
      'index.html',
    ]);
    const home = text(result, 'index.html');
    expect(home).toContain('<script type="module" src="/site/assets/puzzle-boot.0123456789ab.js"></script>');
    expect(home).toContain('"basePath":"/site"');
    expect(text(result, 'about/index.html')).not.toContain('<script');
    // No Wasm, no eval and no inline script: a script-src 'self' policy is enough, so there is nothing to warn about.
    expect(result.warnings).toEqual([]);
    for (const script of home.match(/<script\b[^>]*>/gi)!) expect(script).toMatch(/^<script (?:type="application\/json" class="pb-lock-data"|type="module" src="\/site\/assets\/[^"]+")>$/);
  });

  it('writes no runtime for a site without locks, even when it is given', () => {
    const result = publishSite(makeDoc({ home: '/' }), { puzzleRuntime: runtime });
    expect(result.files.map((file) => file.path)).toEqual(['index.html']);
  });

  it('refuses a site with a lock and no runtime, writing nothing', () => {
    const result = publishSite(lockDoc());
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(codes(result.errors)).toEqual(['missing-puzzle-runtime']);
    expect(result.errors[0]!.message).toContain('(/)');
  });

  it.each([
    ['a file outside its names', [...runtime, { path: 'assets/other.js', content: '', contentType: js }]],
    ['no boot script', runtime.slice(1)],
    ['two boot scripts', [...runtime, { path: 'assets/puzzle-boot.0123456789ae.js', content: '', contentType: js }]],
  ])('refuses a runtime with %s', (_name, files) => {
    expect(codes(publishSite(lockDoc(), { puzzleRuntime: files }).errors)).toEqual(['missing-puzzle-runtime']);
  });

  it('keeps pages out of the runtime’s paths', () => {
    const doc = makeDoc({ home: '/', clash: '/assets/puzzle-ui.0123456789ac.js' });
    const result = publishSite(doc, { puzzleRuntime: runtime });
    expect(codes(result.errors)).toEqual(['path-conflict']);
  });

  it('knows which documents need the runtime', () => {
    expect(needsPuzzleRuntime(lockDoc())).toBe(true);
    expect(needsPuzzleRuntime(makeDoc({ home: '/' }, [node('t', 'text', 'home')]))).toBe(false);
    expect(needsPuzzleRuntime({ ...makeDoc({ home: '/' }), nodes: null } as unknown as SiteDocument)).toBe(false);
  });
});
