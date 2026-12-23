import { describe, expect, it } from 'vitest';
import { LOCK_NOTE, renderHtmlDocument, renderMarkdown, renderPage, type LockData } from './index.js';
import { makeDoc, node } from './test/fixtures.js';

const codes = (warnings: { code: string }[]) => warnings.map((w) => w.code);

const lock = {
  v: 1,
  game: 'chess',
  mode: 'recall',
  start: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  secret: 'passphrase',
  kdf: { alg: 'PBKDF2-SHA256', iter: 300000 },
  salt: 'VVVVVVVVVVVVVVVVVVVVVQ',
  plies: 3,
  content: { iv: 'AQIDBAUGBwgJCgsM', ct: 'CIPHERTEXT' },
};

const locked = (properties: Record<string, unknown>, id = 'secret') => makeDoc([node(id, 'locked', 'home', { properties })]);

/** The JSON in the page's lock data script. */
function lockData(html: string): LockData {
  const json = /<script type="application\/json" class="pb-lock-data">(.*?)<\/script>/s.exec(html)?.[1];
  if (json === undefined) throw new Error('no lock data');
  return JSON.parse(json) as LockData;
}

describe('locked blocks', () => {
  it('render their public text, a no-JavaScript note and the envelope as inert data, kept from snippets', () => {
    const result = renderPage(locked({ label: 'Our game', prompt: 'Replay\nthe opening.', teaser: 'Morphy, 1858.', lock }), 'home', { basePath: '/blog' });
    expect(result.warnings).toEqual([]);
    expect(result.locks).toBe(true);
    expect(result.html).toContain(
      '<div data-node-id="secret" class="pb-node pb-locked" role="group" aria-label="Our game" data-nosnippet="" data-pb-lock="">'
      + '<p class="pb-lock-label">Our game</p><p class="pb-lock-prompt">Replay<br>the opening.</p><p class="pb-lock-teaser">Morphy, 1858.</p>'
      + `<p class="pb-lock-note">${LOCK_NOTE}</p><script type="application/json" class="pb-lock-data">`,
    );
    expect(lockData(result.html)).toEqual({ version: 1, blockId: 'secret', basePath: '/blog', lock });
    // Only a JSON script: nothing on the page runs or loads without the runtime's own boot script.
    expect(result.html.match(/<script\b[^>]*>/gi)).toEqual(['<script type="application/json" class="pb-lock-data">']);
    expect(result.css).toContain('.pb-lock-label');
  });

  it('carry only the envelope’s own fields, so nothing else stored with the lock reaches the page', () => {
    const stray = { ...lock, markdown: 'PLAINTEXT-MARKER', kdf: { ...lock.kdf, note: 'KDF-MARKER' }, content: { ...lock.content, plain: 'CONTENT-MARKER' } };
    const result = renderPage(locked({ label: 'L', lock: stray, body: 'BODY-MARKER' }), 'home');
    for (const marker of ['PLAINTEXT-MARKER', 'KDF-MARKER', 'CONTENT-MARKER', 'BODY-MARKER']) expect(result.html).not.toContain(marker);
    expect(lockData(result.html).lock).toEqual(lock);
  });

  it('leave a stray start out of a hidden-start lock, whose start is part of its secret', () => {
    const { start, ...rest } = lock;
    const hidden = { ...rest, mode: 'hidden-start' };
    const result = renderPage(locked({ label: 'L', lock: { ...hidden, start } }), 'home');
    expect(result.html).not.toContain(start);
    expect(lockData(result.html).lock).toEqual(hidden);
  });

  it('escape what they show and keep the data script closed whatever the document holds', () => {
    const hostile = '</script><script>alert(1)</script>\u2028';
    const result = renderPage(locked({ label: '<b>"x"</b>', prompt: hostile, lock: { ...lock, start: hostile } }, 'a"b'), 'home');
    expect(result.html).toContain('aria-label="&lt;b&gt;&quot;x&quot;&lt;/b&gt;"');
    expect(result.html).toContain('data-node-id="a&quot;b"');
    expect(result.html.match(/<script/g)).toHaveLength(1);
    expect(result.html.slice(result.html.indexOf('pb-lock-data'))).not.toContain('\u2028');
    expect(lockData(result.html)).toMatchObject({ blockId: 'a"b', lock: { start: hostile } });
  });

  it('without a lock show their text, a warning and no data, and load no runtime', () => {
    for (const props of [{ label: 'Soon' }, { label: 'Soon', lock: { ...lock, content: 'x' } }, { lock: [] }]) {
      const result = renderPage(locked(props), 'home');
      expect(codes(result.warnings)).toEqual(['invalid-lock']);
      expect(result.locks).toBeUndefined();
      expect(result.html).not.toContain('data-pb-lock');
      expect(result.html).not.toContain('<script');
      expect(result.html).toContain('<p class="pb-lock-note">This content cannot be unlocked yet.</p>');
    }
    expect(renderPage(locked({ lock: null }), 'home').html).toContain('aria-label="Locked content"');
  });

  it('render no children', () => {
    const doc = makeDoc([node('l', 'locked', 'home', { properties: { label: 'L', lock } }), node('child', 'text', 'l', { properties: { text: 'CHILD-MARKER' } })]);
    const result = renderPage(doc, 'home');
    expect(result.html).not.toContain('CHILD-MARKER');
    expect(codes(result.warnings)).toEqual(['ignored-children']);
  });

  it('load the puzzle runtime’s boot script, after the scene runtime’s, only on pages that have one', () => {
    const options = { lockBootScript: '/assets/puzzle-boot.0123456789ab.js', sceneBootScript: '/assets/scene-boot.0123456789ab.js' };
    const page = renderHtmlDocument(locked({ label: 'L', lock }), 'home', options).html;
    expect(page).toContain('<script type="module" src="/assets/puzzle-boot.0123456789ab.js"></script>');
    expect(page).not.toContain('scene-boot');
    expect(renderHtmlDocument(makeDoc([]), 'home', options).html).not.toContain('<script');
    expect(renderHtmlDocument(locked({ label: 'L' }), 'home', options).html).not.toContain('<script type="module"');
  });
});

describe('text-only Markdown', () => {
  it('leaves every image out', () => {
    const source = 'See ![a map](https://example.com/map.png) and ![x](asset:img-0123456789abcdef).';
    const warnings: unknown[] = [];
    expect(renderMarkdown(source, { basePath: '', warn: (warning) => warnings.push(warning), textOnly: true })).toBe('<p>See  and .</p>');
    expect(warnings).toEqual([]);
    expect(renderMarkdown(source, { basePath: '', warn() {} })).toContain('<img src="https://example.com/map.png"');
  });
});
