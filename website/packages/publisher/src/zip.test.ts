import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createZip } from './zip.js';
import type { PublishedFile } from './types.js';

const file = (path: string, content: string): PublishedFile => ({ path, content, contentType: 'text/plain' });
const files = [file('index.html', '<h1>Hi</h1>'), file('about/index.html', '<p>About</p>')];

describe('createZip', () => {
  it('packs every file with its contents', () => {
    const entries = unzipSync(createZip(files));
    expect(Object.keys(entries).sort()).toEqual(['about/index.html', 'index.html']);
    expect(strFromU8(entries['index.html'] as Uint8Array)).toBe('<h1>Hi</h1>');
    expect(strFromU8(entries['about/index.html'] as Uint8Array)).toBe('<p>About</p>');
  });

  it('puts files in a folder when asked, ignoring stray slashes', () => {
    for (const folder of ['site', '/site/', 'site//']) {
      expect(Object.keys(unzipSync(createZip(files, { folder }))).sort()).toEqual(['site/about/index.html', 'site/index.html']);
    }
  });

  it('round-trips non-ASCII content', () => {
    const text = '<p>café — 日本語 — 🎨</p>';
    expect(strFromU8(unzipSync(createZip([file('a.html', text)]))['a.html'] as Uint8Array)).toBe(text);
  });

  it('is reproducible: the same files give identical bytes', () => {
    expect(createZip(files)).toEqual(createZip(files));
  });

  it('stamps every entry with the fixed date 2000-01-01 00:00', () => {
    // ZIP local file header: signature, then at offset 10 the DOS time and at 12 the DOS date (little-endian).
    const bytes = createZip(files);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(10, true)).toBe(0);
    expect(view.getUint16(12, true)).toBe(((2000 - 1980) << 9) | (1 << 5) | 1);
  });

  it('produces a valid, empty archive for no files', () => {
    expect(unzipSync(createZip([]))).toEqual({});
  });
});
