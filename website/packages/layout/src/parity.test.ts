/**
 * The solver's promise is that its boxes are where the browser puts the renderer's output.
 * This renders each fixture page with @portfolio-blog/renderer, lays it out in Chromium at
 * several widths, and compares every node's box with the solver's.
 *
 * Text sizes come from the browser (the solver cannot shape text), passed in as `measured`,
 * so everything else must match exactly. Needs Playwright's Chromium: in CI that is required;
 * locally the test is skipped if it is not installed (`pnpm exec playwright install chromium`).
 */
import { renderPage } from '@portfolio-blog/renderer';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLayoutSolverSync, type Frame } from './index.js';
import { PARITY_PAGES } from './test/fixtures.js';

/** Chromium lays out in 1/64 px; the solver in f32. */
const TOLERANCE = 0.02;
const WIDTHS = [360, 640, 700, 800, 1024, 1100, 1300];

let browser: Browser | undefined;
let launchError: unknown;

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    launchError = error;
  }
});

afterAll(async () => {
  await browser?.close();
});

interface Measured {
  pageWidth: number;
  pageHeight: number;
  boxes: Record<string, { x: number; y: number; width: number; height: number }>;
}

async function measure(html: string, css: string, width: number): Promise<Measured> {
  const page = await browser!.newPage({ viewport: { width, height: 800 } });
  try {
    await page.setContent(`<!doctype html><html><head><style>body { margin: 0; }\n${css}</style></head><body>${html}</body></html>`);
    return await page.evaluate(() => {
      const main = document.querySelector('main')!.getBoundingClientRect();
      const boxes: Measured['boxes'] = {};
      for (const element of document.querySelectorAll('[data-node-id]')) {
        const r = element.getBoundingClientRect();
        boxes[element.getAttribute('data-node-id')!] = { x: r.x - main.x, y: r.y - main.y, width: r.width, height: r.height };
      }
      return { pageWidth: main.width, pageHeight: main.height, boxes };
    });
  } finally {
    await page.close();
  }
}

describe('solver matches Chromium', () => {
  const solver = loadLayoutSolverSync();

  for (const [name, doc] of Object.entries(PARITY_PAGES)) {
    it.for(WIDTHS)(`${name} page at %ipx`, async (width, context) => {
      if (!browser) {
        if (process.env.CI) throw launchError;
        context.skip();
      }
      const { html, css, warnings } = renderPage(doc, 'home');
      expect(warnings).toEqual([]);
      const dom = await measure(html, css, width);

      // Only what the solver cannot know: the size of text without a rect.
      const contentSized = solver.solve(doc, 'home', { width: dom.pageWidth, viewportWidth: width }).frames.filter((f) => f.contentSized);
      const measured = Object.fromEntries(contentSized.map((f) => [f.id, dom.boxes[f.id]!]));
      const layout = solver.solve(doc, 'home', { width: dom.pageWidth, viewportWidth: width, measured });

      expect(layout.warnings).toEqual([]);
      expect(layout.unmeasured).toEqual([]);
      expect(layout.frames.map((f) => f.id).sort()).toEqual(Object.keys(dom.boxes).sort());
      const off = (frame: Frame) => {
        const box = dom.boxes[frame.id]!;
        return (['x', 'y', 'width', 'height'] as const)
          .filter((key) => Math.abs(frame[key] - box[key]) > TOLERANCE)
          .map((key) => `${frame.id}.${key}: solver ${frame[key]}, browser ${box[key]}`);
      };
      expect(layout.frames.flatMap(off)).toEqual([]);
      expect(Math.abs(layout.height - dom.pageHeight)).toBeLessThanOrEqual(TOLERANCE);
    });
  }
});
