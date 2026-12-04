import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { sceneRuntimeFiles } from './files.js';

const files = sceneRuntimeFiles();
const [SCENE_BOOT_PATH, SCENE_VIEWER_PATH, SCENE_WASM_PATH] = files.map((f) => f.path) as [string, string, string];
const bytes = (content: string | Uint8Array) => (typeof content === 'string' ? Buffer.from(content) : Buffer.from(content));
const brotli = (content: string | Uint8Array) =>
  brotliCompressSync(bytes(content), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const file = (path: string) => files.find((f) => f.path === path)!;

describe('scene runtime files', () => {
  it('names every file by the first 12 hex digits of its SHA-256', () => {
    expect(SCENE_BOOT_PATH).toMatch(/^assets\/scene-boot\./);
    expect(SCENE_VIEWER_PATH).toMatch(/^assets\/scene-viewer\./);
    expect(SCENE_WASM_PATH).toMatch(/^assets\/scene-interaction\./);
    for (const { path, content } of files) {
      const digest = createHash('sha256').update(bytes(content)).digest('hex').slice(0, 12);
      expect(path).toMatch(/^assets\/scene-(boot|viewer|interaction)\.[0-9a-f]{12}\.(js|wasm)$/);
      expect(path).toContain(`.${digest}.`);
    }
  });

  it('has the boot script import the viewer by its name, next to it', () => {
    const boot = file(SCENE_BOOT_PATH).content as string;
    expect(boot).toContain(`"./${SCENE_VIEWER_PATH.slice('assets/'.length)}"`);
    expect(boot).not.toMatch(/\bfrom\s*["']/);
  });

  it('serves the Wasm as a real module, the same bytes the editor embeds', () => {
    const wasm = file(SCENE_WASM_PATH);
    expect(wasm.contentType).toBe('application/wasm');
    expect(WebAssembly.validate(wasm.content as Uint8Array<ArrayBuffer>)).toBe(true);
    expect(Buffer.from(wasm.content as Uint8Array).equals(readFileSync(new URL('./generated/scene-interaction.wasm', import.meta.url)))).toBe(true);
  });

  it('keeps within the size budgets', () => {
    const wasm = file(SCENE_WASM_PATH).content;
    const viewer = file(SCENE_VIEWER_PATH).content;
    const boot = file(SCENE_BOOT_PATH).content;
    const report = { wasm: wasm.length, wasmBrotli: brotli(wasm), viewerBrotli: brotli(viewer), boot: boot.length };
    console.log(`scene runtime sizes: ${JSON.stringify(report)}`);
    expect(report.wasm).toBeLessThanOrEqual(150 * 1024);
    expect(report.wasmBrotli).toBeLessThanOrEqual(60 * 1024);
    expect(report.viewerBrotli).toBeLessThanOrEqual(200 * 1024);
    expect(report.boot).toBeLessThanOrEqual(2 * 1024);
  });

  // The meshopt decoder can start workers from a Blob URL, which a strict CSP blocks: the viewer never asks it to,
  // and sets up no Draco or KTX2 decoder, which need workers too. (three's glTF loader names both in its errors.)
  it('starts no workers', () => {
    const sources = readdirSync(new URL('./viewer/', import.meta.url))
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => readFileSync(new URL(`./viewer/${name}`, import.meta.url), 'utf8'));
    expect(sources.length).toBeGreaterThan(3);
    for (const source of sources) expect(/useWorkers|new Worker|setDRACOLoader|setKTX2Loader/.test(source)).toBe(false);
  });
});
