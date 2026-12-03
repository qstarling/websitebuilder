/**
 * Published animations in a real browser: a page with load, hover and in-view animations, rendered as the
 * publisher writes it and served (through Playwright's routing) under a script policy that allows no inline
 * script. It needs no editor or dev server, so it runs on every engine: Chromium by default, or the one
 * PB_BROWSER names (`firefox`, `webkit`), as CI's browser matrix runs it. Without the browser every test fails,
 * saying how to install it, unless SKIP_BROWSER=1 is set.
 */
import { IN_VIEW_SCRIPT, renderHtmlDocument } from '@portfolio-blog/renderer';
import { chromium, firefox, webkit, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { animatedPage } from './test-documents';

const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;
const ORIGIN = 'http://published.test';

let browser: Browser | undefined;
let launchError: unknown;

beforeAll(async () => {
  if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
  try {
    browser = await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (process.env.SKIP_BROWSER === '1') console.warn(`\n[published-animations.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
  }
});

afterAll(async () => {
  await browser?.close();
});

beforeEach((context) => {
  if (browser) return;
  if (process.env.SKIP_BROWSER === '1') return context.skip();
  throw new Error(
    `${engine} could not be launched, so the published animation tests cannot run. Install it with `
    + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
    + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
  );
});

/** Opens the published `animatedPage()` in a new context with `options`, served under a strict script policy. */
async function openPublished(options: BrowserContextOptions = {}): Promise<Page> {
  const site = await (await browser!.newContext(options)).newPage();
  const html = renderHtmlDocument(animatedPage(), 'home', { inViewScript: '/in-view.js' }).html;
  // No inline script may run: the in-view script works as a same-origin file.
  const headers = { 'content-security-policy': "script-src 'self'" };
  await site.route(`${ORIGIN}/animated/`, (route) => route.fulfill({ body: html, contentType: 'text/html', headers }));
  await site.route(`${ORIGIN}/in-view.js`, (route) => route.fulfill({ body: IN_VIEW_SCRIPT, contentType: 'text/javascript', headers }));
  await site.goto(`${ORIGIN}/animated/`);
  return site;
}
const style = (site: Page, id: string, property: 'opacity' | 'animationName') =>
  site.locator(`[data-node-id="${id}"]`).evaluate((el, name) => getComputedStyle(el)[name], property);

describe(`published animations (${engine})`, () => {
  it('fades in on load, and holds an element below the fold until it scrolls into view', async () => {
    const site = await openPublished();
    // Waits for the element's animations to finish, rather than for a fixed time: a busy machine runs them late.
    const finished = (id: string) =>
      site.locator(`[data-node-id="${id}"]`).evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)).then(() => undefined));
    await finished('top');
    expect(await style(site, 'top', 'opacity')).toBe('1');
    await expect.poll(() => site.evaluate(() => document.documentElement.classList.contains('pb-in-view-ready'))).toBe(true);
    expect(await style(site, 'below', 'opacity')).toBe('0');
    await site.locator('[data-node-id="below"]').scrollIntoViewIfNeeded();
    await expect.poll(() => site.locator('[data-node-id="below"]').getAttribute('class')).toContain('pb-in-view');
    await finished('below');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    await site.context().close();
  });

  it('plays a hover animation while hovered, without restarting the load animation', async () => {
    const site = await openPublished();
    const card = site.locator('[data-node-id="card"]');
    // Which of the card's animations are playing, and how far the load animation (kept from the start) has got.
    const playing = () => card.evaluate((el) => {
      const loadPlay = (window as unknown as { loadPlay: Animation }).loadPlay;
      return { count: el.getAnimations().length, loadKept: el.getAnimations().includes(loadPlay), loadTime: Number(loadPlay.currentTime) };
    });
    await card.evaluate((el) => {
      (window as unknown as { loadPlay: Animation }).loadPlay = el.getAnimations()[0]!;
    });
    const before = await playing();
    expect(before.count).toBe(1);

    await card.hover();
    await expect.poll(async () => (await playing()).count).toBe(2);
    const hovered = await playing();
    // The same load animation carries on from where it was: a restart would be a new Animation, back at 0.
    expect(hovered.loadKept).toBe(true);
    expect(hovered.loadTime).toBeGreaterThanOrEqual(before.loadTime);
    expect(await card.evaluate((el) => getComputedStyle(el).animationIterationCount)).toBe('1, infinite');

    // Moving off stops the hover animation and leaves the load animation still running.
    await site.mouse.move(1, 1);
    await expect.poll(async () => (await playing()).count).toBe(1);
    const left = await playing();
    expect(left.loadKept).toBe(true);
    expect(left.loadTime).toBeGreaterThanOrEqual(hovered.loadTime);
    await site.context().close();
  });

  it('shows everything, unanimated, without JavaScript', async () => {
    const site = await openPublished({ javaScriptEnabled: false });
    expect(await style(site, 'below', 'animationName')).toBe('none');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    await site.context().close();
  });

  it('does not move at all for visitors who ask for reduced motion', async () => {
    const site = await openPublished({ reducedMotion: 'reduce' });
    expect(await style(site, 'top', 'animationName')).toBe('none');
    expect(await style(site, 'below', 'animationName')).toBe('none');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    await site.context().close();
  });
});
