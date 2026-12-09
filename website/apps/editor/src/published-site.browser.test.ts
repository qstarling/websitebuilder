/**
 * The site header, footer and navigation of a published site in a real browser: the sample portfolio with an About
 * page, a blog and a tag, published by the publisher and served (through Playwright's routing) under a script policy
 * that allows no inline script. Like published-animations.browser.test.ts it needs no editor or dev server, so it
 * runs on every engine: Chromium by default, or the one PB_BROWSER names (`firefox`, `webkit`), as CI's browser
 * matrix runs it. Without the browser every test fails, saying how to install it, unless SKIP_BROWSER=1 is set.
 */
import { addContentItem, type AssetRef, type SiteDocument } from '@portfolio-blog/document';
import { publishSite, type PublishResult } from '@portfolio-blog/publisher';
import { chromium, firefox, webkit, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { makeStarterDocument } from './starter-documents';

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
    if (process.env.SKIP_BROWSER === '1') console.warn(`\n[published-site.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
  }
});

afterAll(async () => {
  await browser?.close();
});

beforeEach((context) => {
  if (browser) return;
  if (process.env.SKIP_BROWSER === '1') return context.skip();
  throw new Error(
    `${engine} could not be launched, so the published site tests cannot run. Install it with `
    + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
    + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
  );
});

/**
 * The sample portfolio with an About page, a blog with a tagged post, and links to the home page, the blog listing and
 * the About page (as an address). The home page also has a `nav` element of its own.
 */
function siteDocument(): SiteDocument {
  const starter = makeStarterDocument();
  const doc: SiteDocument = {
    ...starter,
    pages: { ...starter.pages, about: { id: 'about', route: '/about', title: 'About' } },
    nodes: { ...starter.nodes, menu: { id: 'menu', type: 'nav', parentId: 'home', order: 1, properties: { label: 'Sections' } } },
    content: { posts: [], projects: [], postsListing: { route: '/blog', title: 'Journal' } },
    site: {
      ...starter.site,
      nav: [{ label: 'Home', page: 'home' }, { label: 'Journal', listing: 'posts' }, { label: 'About', url: '/about' }],
      footer: { text: '© Studio Sample', nav: true },
    },
  };
  return addContentItem(doc, 'posts', { title: 'First post', body: 'Hello.', tags: ['notes'], publishedAt: '2024-01-01T00:00:00Z' }).document;
}

const published = publishSite(siteDocument(), { now: '2025-01-01T00:00:00Z' });

/** Each open page's uncaught errors and console errors, a CSP violation among them. */
const problems = new WeakMap<Page, string[]>();

/** A 1×1 PNG: every image file of the site with images below is served as it. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** An image in the asset pipeline, with PNG variants 64 and 640 px wide. */
const fern: AssetRef = {
  id: 'img-fern',
  type: 'image',
  url: 'https://assets.example/files/fern-640w.0123456789ab.png',
  mimeType: 'image/png',
  width: 640,
  height: 640,
  variants: [64, 640].map((width) => {
    const file = `fern-${width}w.0123456789ab.png`;
    return { url: `https://assets.example/files/${file}`, file, mimeType: 'image/png', width, height: width, bytes: PNG.length };
  }),
};

/** The same site with the image in its first post and as its icon, published with its images bundled. */
const withImages = (() => {
  const doc = siteDocument();
  const posts = doc.content!.posts!.map((post) => ({ ...post, body: 'A fern: ![A fern](asset:img-fern)' }));
  return publishSite(
    { ...doc, assets: { ...doc.assets, [fern.id]: fern }, content: { ...doc.content!, posts }, site: { ...doc.site, favicon: fern.id } },
    { now: '2025-01-01T00:00:00Z', bundleAssets: true },
  );
})();

/** Opens `path` of the published site in a new context with `options`, every file served under a strict script policy. */
async function openPublished(path: string, options: BrowserContextOptions = {}, result: PublishResult = published): Promise<Page> {
  const site = await (await browser!.newContext(options)).newPage();
  const seen: string[] = [];
  problems.set(site, seen);
  site.on('pageerror', (error) => seen.push(error.message));
  site.on('console', (message) => { if (message.type() === 'error') seen.push(message.text()); });
  const headers = { 'content-security-policy': "script-src 'self'" };
  for (const asset of result.assets) await site.route(`${ORIGIN}/${asset.path}`, (request) => request.fulfill({ body: PNG, contentType: asset.mimeType }));
  for (const file of result.files) {
    const route = `${ORIGIN}/${file.path.replace(/(^|\/)index\.html$/, '$1')}`;
    const contentType = file.path.endsWith('.html') ? 'text/html' : file.path.endsWith('.js') ? 'text/javascript' : undefined;
    await site.route(route, (request) => request.fulfill({ body: typeof file.content === 'string' ? file.content : Buffer.from(file.content), headers, ...(contentType ? { contentType } : {}) }));
  }
  await site.goto(`${ORIGIN}${path}`);
  return site;
}

/** Closes the page, which must have logged no error and broken no policy. */
async function close(site: Page): Promise<void> {
  expect(problems.get(site)).toEqual([]);
  await site.context().close();
}

/** The header's links, each with its `aria-current`. */
const currentLinks = (site: Page) =>
  site.locator('header nav[aria-label="Site"] a').evaluateAll((links) => links.map((link) => [link.textContent, link.getAttribute('aria-current')]));

describe(`the published site header and footer (${engine})`, () => {
  it('publishes every page with them', () => {
    expect(published.errors).toEqual([]);
    expect(published.warnings).toEqual([]);
    const paths = published.files.map((file) => file.path);
    expect(paths).toEqual(expect.arrayContaining(['index.html', 'about/index.html', 'blog/index.html', 'blog/tags/notes/index.html']));
  });

  it('shows the skip link when it is focused, and following it moves focus to the page’s main content', async () => {
    const site = await openPublished('/');
    const skip = site.locator('a.pb-skip');
    expect(await skip.getAttribute('href')).toBe('#pb-main');
    expect(await skip.boundingBox()).toMatchObject({ width: 1, height: 1 });
    await skip.focus();
    expect(await skip.evaluate((el) => el === document.activeElement)).toBe(true);
    const box = (await skip.boundingBox())!;
    expect(box.width).toBeGreaterThan(20);
    expect(box.height).toBeGreaterThan(10);

    await skip.press('Enter');
    await expect.poll(() => site.evaluate(() => location.hash)).toBe('#pb-main');
    // main takes focus from script only, which following a link to it gives it in every engine.
    await expect.poll(() => site.evaluate(() => document.activeElement === document.querySelector('main#pb-main'))).toBe(true);
    expect(await site.locator('main#pb-main').evaluate((el) => (el as HTMLElement).tabIndex)).toBe(-1);
    await close(site);
  });

  it('marks the link to where the visitor is', async () => {
    const cases: [string, (string | null)[][]][] = [
      ['/', [['Home', 'page'], ['Journal', null], ['About', null]]],
      ['/about/', [['Home', null], ['Journal', null], ['About', 'page']]],
      ['/blog/', [['Home', null], ['Journal', 'page'], ['About', null]]],
      ['/blog/first-post/', [['Home', null], ['Journal', 'true'], ['About', null]]],
      ['/blog/tags/notes/', [['Home', null], ['Journal', 'true'], ['About', null]]],
    ];
    for (const [path, expected] of cases) {
      const site = await openPublished(path);
      expect(await currentLinks(site), path).toEqual(expected);
      // The footer repeats them.
      expect(await site.locator('footer nav[aria-label="Footer"] a').count(), path).toBe(3);
      await close(site);
    }
  });

  it('shows a post’s bundled image, and the site’s icon', async () => {
    expect(withImages.errors).toEqual([]);
    expect(withImages.warnings).toEqual([]);
    const site = await openPublished('/blog/first-post/', {}, withImages);
    const image = site.locator('.pb-body img');
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    expect(await image.getAttribute('alt')).toBe('A fern');
    expect(await image.evaluate((img: HTMLImageElement) => new URL(img.currentSrc).pathname)).toMatch(/^\/assets\/fern-\d+w\.0123456789ab\.png$/);
    const icon = await site.locator('link[rel="icon"]').getAttribute('href');
    expect(icon).toBe('/assets/fern-64w.0123456789ab.png');
    // Fetched from the page, which the site's routes answer.
    expect(await site.evaluate(async (href) => (await fetch(href)).status, icon!)).toBe(200);
    await close(site);
  });

  it('fits a 320 px wide screen without scrolling sideways', async () => {
    for (const path of ['/', '/blog/first-post/', '/blog/tags/notes/']) {
      const site = await openPublished(path, { viewport: { width: 320, height: 640 } });
      const widths = await site.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(widths.scroll, path).toBeLessThanOrEqual(widths.client);
      expect(await site.locator('header.pb-site-header').isVisible()).toBe(true);
      await close(site);
    }
  });
});
