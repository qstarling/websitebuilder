/**
 * Published animations in a real browser: a page with load, hover, in-view, staggered, click, focus, cross-node and
 * scroll-linked animations, rendered as the publisher writes it and served (through Playwright's routing) under a
 * script policy that allows no inline script. It needs no editor or dev server, so it runs on every engine: Chromium by default, or the one
 * PB_BROWSER names (`firefox`, `webkit`), as CI's browser matrix runs it. Without the browser every test fails,
 * saying how to install it, unless SKIP_BROWSER=1 is set.
 */
import type { SiteDocument } from '@portfolio-blog/document';
import { MOTION_SCRIPT, renderHtmlDocument } from '@portfolio-blog/renderer';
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

/** Each open page's uncaught errors and console errors, a CSP violation among them. */
const problems = new WeakMap<Page, string[]>();

/** Opens the published `doc` (`animatedPage()`) in a new context with `options`, served under a strict script policy. */
async function openPublished(options: BrowserContextOptions = {}, doc: SiteDocument = animatedPage()): Promise<Page> {
  const site = await (await browser!.newContext(options)).newPage();
  const seen: string[] = [];
  problems.set(site, seen);
  site.on('pageerror', (error) => seen.push(error.message));
  site.on('console', (message) => { if (message.type() === 'error') seen.push(message.text()); });
  const html = renderHtmlDocument(doc, 'home', { motionScript: '/motion.js' }).html;
  // No inline script may run: the motion script works as a same-origin file.
  const headers = { 'content-security-policy': "script-src 'self'" };
  await site.route(`${ORIGIN}/animated/`, (route) => route.fulfill({ body: html, contentType: 'text/html', headers }));
  await site.route(`${ORIGIN}/motion.js`, (route) => route.fulfill({ body: MOTION_SCRIPT, contentType: 'text/javascript', headers }));
  await site.goto(`${ORIGIN}/animated/`);
  return site;
}

/** Closes the page, which must have logged no error and broken no policy. */
async function close(site: Page): Promise<void> {
  expect(problems.get(site)).toEqual([]);
  await site.context().close();
}

const node = (site: Page, id: string) => site.locator(`[data-node-id="${id}"]`);
const style = (site: Page, id: string, property: 'opacity' | 'animationName' | 'animationDelay') =>
  node(site, id).evaluate((el, name) => getComputedStyle(el)[name], property);
const animationCount = (site: Page, id: string) => node(site, id).evaluate((el) => el.getAnimations().length);
/** Waits for the element's animations to finish, rather than for a fixed time: a busy machine runs them late. */
const finished = (site: Page, id: string) =>
  node(site, id).evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)).then(() => undefined));
/** Waits for `count` frames to be drawn. */
const frames = (site: Page, count: number) =>
  site.evaluate((left) => new Promise<void>((resolve) => {
    const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  }), count);
const markedReady = (site: Page) => site.evaluate(() => document.documentElement.classList.contains('pb-in-view-ready'));
/** Scrolls the element into view and waits for the motion script to mark it in view. */
async function scrollIn(site: Page, id: string): Promise<void> {
  await node(site, id).scrollIntoViewIfNeeded();
  await expect.poll(() => node(site, id).getAttribute('class')).toContain('pb-in-view');
}
const isFocused = (site: Page, id: string) => node(site, id).evaluate((el) => el === document.activeElement);

describe(`published animations (${engine})`, () => {
  it('fades in on load, and holds an element below the fold until it scrolls into view', async () => {
    const site = await openPublished();
    await finished(site, 'top');
    expect(await style(site, 'top', 'opacity')).toBe('1');
    await expect.poll(() => markedReady(site)).toBe(true);
    expect(await style(site, 'below', 'opacity')).toBe('0');
    await scrollIn(site, 'below');
    await finished(site, 'below');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    await close(site);
  });

  it('plays a hover animation while hovered, without restarting the load animation', async () => {
    const site = await openPublished();
    const card = node(site, 'card');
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
    await close(site);
  });

  it('leaves the site header\'s copy of a component still, while the page\'s copy and the rest of the page play', async () => {
    // A component with a heading that fades in when in view, shown in the header and again below the first spacer.
    const doc = animatedPage();
    doc.nodes.badge = { id: 'badge', type: 'container', parentId: null };
    doc.nodes.badgeText = { id: 'badgeText', type: 'heading', parentId: 'badge', order: 0, properties: { text: 'Badge' }, animations: [{ timelineId: 'fade', trigger: 'in-view' }] };
    doc.nodes.badgeBelow = { id: 'badgeBelow', type: 'component', parentId: 'home', order: 2.5, properties: { component: 'badge' } };
    doc.site = { header: { component: 'badge' } };
    const site = await openPublished({}, doc);
    const inHeader = site.locator('header [data-node-id="badgeText"]');
    const inPage = site.locator('main [data-node-id="badgeText"]');
    await expect.poll(() => markedReady(site)).toBe(true);
    await frames(site, 2);
    // The header's copy is shown as it is, never held at the first keyframe; the page's waits to be scrolled to.
    expect(await inHeader.evaluate((el) => [getComputedStyle(el).opacity, el.getAnimations().length])).toEqual(['1', 0]);
    expect(await inPage.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
    // The page's other plays are unchanged: on load, on hovering another node, and in view.
    await finished(site, 'top');
    expect(await style(site, 'top', 'opacity')).toBe('1');
    await node(site, 'source').hover();
    await expect.poll(() => animationCount(site, 'target')).toBe(1);
    expect(await style(site, 'below', 'opacity')).toBe('0');
    await scrollIn(site, 'below');
    await finished(site, 'below');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    await inPage.scrollIntoViewIfNeeded();
    await expect.poll(() => inPage.getAttribute('class')).toContain('pb-in-view');
    await inPage.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
    expect(await inPage.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    expect(await inHeader.evaluate((el) => el.getAnimations().length)).toBe(0);
    await close(site);
  });

  it('plays a stagger on each child in turn once the list scrolls into view', async () => {
    const site = await openPublished();
    const items = ['item0', 'item1', 'item2'];
    await expect.poll(() => markedReady(site)).toBe(true);
    for (const id of items) {
      expect(await style(site, id, 'opacity')).toBe('0');
      expect(await node(site, id).evaluate((el) => el.getAnimations().map((animation) => animation.playState))).toEqual(['paused']);
    }
    await scrollIn(site, 'list');
    // The offsets are in the CSS, so reading them involves no race with the clock.
    expect(await Promise.all(items.map((id) => style(site, id, 'animationDelay')))).toEqual(['0s', '0.08s', '0.16s']);
    for (const id of items) await finished(site, id);
    expect(await Promise.all(items.map((id) => style(site, id, 'opacity')))).toEqual(['1', '1', '1']);
    await close(site);
  });

  it('toggles a click animation from a button, by keyboard and by mouse, and plays it back on release', async () => {
    const site = await openPublished();
    const toggle = node(site, 'toggle');
    await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('false');
    expect(await style(site, 'panel', 'animationName')).toBe('none');
    await toggle.focus();
    expect(await isFocused(site, 'toggle')).toBe(true);
    await site.keyboard.press('Enter');
    expect(await toggle.getAttribute('aria-pressed')).toBe('true');
    expect(await style(site, 'panel', 'animationName')).toBe('pb-anim-x');
    await site.keyboard.press('Space');
    expect(await toggle.getAttribute('aria-pressed')).toBe('false');
    expect(await style(site, 'panel', 'animationName')).toBe('pb-anim-x_r');
    await toggle.click();
    expect(await toggle.getAttribute('aria-pressed')).toBe('true');
    expect(await style(site, 'panel', 'animationName')).toBe('pb-anim-x');
    await close(site);
  });

  it('plays a click inside a component only in the instance whose button was pressed', async () => {
    const site = await openPublished();
    const inside = (instance: string, id: string) => site.locator(`[data-node-id="${instance}"] [data-node-id="${id}"]`);
    const name = (instance: string) => inside(instance, 'chipText').evaluate((el) => getComputedStyle(el).animationName);
    await expect.poll(() => inside('chipB', 'chipToggle').getAttribute('aria-pressed')).toBe('false');
    await inside('chipA', 'chipToggle').click();
    expect(await inside('chipA', 'chipToggle').getAttribute('aria-pressed')).toBe('true');
    expect(await name('chipA')).toBe('pb-anim-x');
    expect(await name('chipB')).toBe('none');
    await inside('chipB', 'chipToggle').click();
    await inside('chipA', 'chipToggle').click();
    expect(await name('chipA')).toBe('pb-anim-x_r');
    expect(await name('chipB')).toBe('pb-anim-x');
    await close(site);
  });

  it('plays a focus animation while something in its element has focus', async () => {
    const site = await openPublished();
    expect(await animationCount(site, 'form')).toBe(0);
    const send = node(site, 'send');
    await send.focus();
    expect(await isFocused(site, 'send')).toBe(true);
    await expect.poll(() => animationCount(site, 'form')).toBe(1);
    await send.blur();
    expect(await isFocused(site, 'send')).toBe(false);
    await expect.poll(() => animationCount(site, 'form')).toBe(0);
    await close(site);
  });

  it('plays an animation on one element while another, not its ancestor, is hovered', async () => {
    const site = await openPublished();
    expect(await animationCount(site, 'target')).toBe(0);
    await node(site, 'source').hover();
    await expect.poll(() => animationCount(site, 'target')).toBe(1);
    await site.mouse.move(1, 1);
    await expect.poll(() => animationCount(site, 'target')).toBe(0);
    await close(site);
  });

  it('links scroll animations to scrolling where the browser can, and otherwise plays an entry once in view', async () => {
    const site = await openPublished();
    // The renderer's own condition for linking plays to scrolling.
    const native = await site.evaluate(() => CSS.supports('(animation-timeline: view()) and (animation-range: entry 0% entry 100%)'));
    console.info(`[published-animations] ${engine}: animation-timeline ${native ? 'native' : 'unsupported, fallback'}`);
    if (engine === 'chromium') expect(native).toBe(true);
    if (native) {
      // Half way through the entry: the element's top is half its height above the bottom of the window.
      const scrollEntry = (fraction: number) => node(site, 'entry').evaluate((el, part) => {
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight + (el as HTMLElement).offsetHeight * part);
      }, fraction);
      await scrollEntry(0.5);
      await frames(site, 2);
      const half = Number(await style(site, 'entry', 'opacity'));
      expect(half).toBeGreaterThan(0);
      expect(half).toBeLessThan(1);
      expect(await node(site, 'entry').evaluate((el) => el.getAnimations()[0]!.timeline !== document.timeline)).toBe(true);
      await scrollEntry(0.25);
      await frames(site, 2);
      expect(Number(await style(site, 'entry', 'opacity'))).toBeLessThan(half);
    } else {
      await expect.poll(() => markedReady(site)).toBe(true);
      expect(await style(site, 'entry', 'opacity')).toBe('0');
      await scrollIn(site, 'entry');
      await finished(site, 'entry');
      expect(await style(site, 'entry', 'opacity')).toBe('1');
      for (const id of ['cover', 'pageLinked']) {
        expect(await animationCount(site, id)).toBe(0);
        expect(await style(site, id, 'opacity')).toBe('1');
      }
    }
    await close(site);
  });

  it('shows everything, unanimated, without JavaScript, and claims no pressed state', async () => {
    const site = await openPublished({ javaScriptEnabled: false });
    expect(await style(site, 'below', 'animationName')).toBe('none');
    expect(await style(site, 'below', 'opacity')).toBe('1');
    expect(await node(site, 'toggle').getAttribute('aria-pressed')).toBeNull();
    await node(site, 'toggle').click();
    expect(await style(site, 'panel', 'animationName')).toBe('none');
    expect(await style(site, 'panel', 'opacity')).toBe('1');
    await close(site);
  });

  it('does not move at all for visitors who ask for reduced motion, whatever starts it', async () => {
    const site = await openPublished({ reducedMotion: 'reduce' });
    const toggle = node(site, 'toggle');
    await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('false');
    await toggle.click();
    expect(await toggle.getAttribute('aria-pressed')).toBe('true');
    await node(site, 'card').hover();
    await node(site, 'source').hover();
    await node(site, 'send').focus();
    for (const id of ['below', 'list', 'entry', 'cover', 'pageLinked', 'spacer4']) await node(site, id).scrollIntoViewIfNeeded();
    await frames(site, 2);
    expect(await site.evaluate(() => document.getAnimations().length)).toBe(0);
    const animated = ['top', 'card', 'panel', 'form', 'target', 'below', 'item0', 'item1', 'item2', 'entry', 'cover', 'pageLinked'];
    expect(await Promise.all(animated.map((id) => style(site, id, 'opacity')))).toEqual(animated.map(() => '1'));
    await close(site);
  });
});
