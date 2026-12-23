/**
 * Published locked content in a real browser: locks made with puzzle-lock in Node, a site published with the real
 * runtime and served over HTTP on 127.0.0.1 (a secure context, as WebCrypto needs) under `script-src 'self'`, and
 * driven with Playwright: every game in both modes, with the mouse, typed moves and the keyboard alone; a wrong line
 * and a wrong passphrase; axe before and after unlocking; no JavaScript; and plain HTTP. Needs Chromium
 * (`pnpm exec playwright install chromium`); without it every test fails, saying how to install it, unless
 * SKIP_BROWSER=1 is set. PB_BROWSER=firefox or PB_BROWSER=webkit runs the same tests on that engine, as CI's browser
 * matrix does. Under `pnpm run coverage` the pages load the runtime unminified, with source maps, and what they run
 * counts towards the package's coverage (scripts/browser-coverage.mjs).
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmptyDocument, type SiteDocument } from '@portfolio-blog/document';
import { createLock, ITERATIONS, sealContent, type Game, type LockEnvelope, type Mode } from '@portfolio-blog/puzzle-lock';
import { publishSite, type PublishResult } from '@portfolio-blog/publisher';
import type { AxeResults } from 'axe-core';
import { chromium, firefox, webkit, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { browserCoverage } from '../../../scripts/browser-coverage.mjs';
import { runtimeFiles } from '../scripts/build.mjs';
import { puzzleRuntimeFiles } from './files.js';
import { VIEWS } from './runtime/games.js';

const CSP = "script-src 'self'";
const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const skipBrowser = process.env.SKIP_BROWSER === '1';
const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
/** The runtime's files as the pages load them; their source maps' sources are relative to the package's root. */
const coverage = browserCoverage({
  package: 'packages/puzzle-runtime',
  file: ({ pathname }) => (pathname.startsWith('/assets/puzzle-') ? join(packageRoot, basename(pathname)) : null),
});

interface Case {
  game: Game;
  mode: Mode;
  /** The owner's start; in hidden-start mode what the visitor sets up. */
  start: string;
  moves: string[];
  passphrase?: string;
}

/**
 * One page per case, at `/<name>`, with one locked block whose content is `# Opened <name>`, a link, and Markdown that
 * would run script if it were not rendered safely. `/broken` has a lock whose iteration count is out of bounds.
 */
const CASES: Record<string, Case> = {
  'tictactoe-recall': { game: 'tictactoe', mode: 'recall', start: '.........:x', moves: ['4', '0', '8'] },
  'tictactoe-hidden': { game: 'tictactoe', mode: 'hidden-start', start: 'x...o....:x', moves: ['8'] },
  'checkers-recall': { game: 'checkers', mode: 'recall', start: 'B:W21,22,23,24,25,26,27,28,29,30,31,32:B1,2,3,4,5,6,7,8,9,10,11,12', moves: ['11-15', '23-19', '8-11'] },
  'checkers-hidden': { game: 'checkers', mode: 'hidden-start', start: 'B:W6,7,14,15,28:BK18', moves: ['18x11x2x9x18'], passphrase: 'crown' },
  'chess-recall': { game: 'chess', mode: 'recall', start: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', moves: ['e2e4', 'e7e5', 'g1f3'], passphrase: 'fish tank' },
  'chess-hidden': { game: 'chess', mode: 'hidden-start', start: 'k7/4P3/8/8/8/8/8/K7 w - - 0 1', moves: ['e7e8q'] },
};

let browser: Browser | undefined;
let launchError: unknown;
let server: Server;
let origin = '';
let published: PublishResult;
const site = new Map<string, { body: string; type: string }>();

const HOSTILE = '<img src=x onerror="window.pwned=1"> [run](javascript:window.pwned=1) ![pic](https://example.com/x.png)';

async function siteDocument(): Promise<SiteDocument> {
  const doc = createEmptyDocument();
  doc.pages = {};
  const add = (name: string, lock: LockEnvelope) => {
    doc.pages[name] = { id: name, route: `/${name}`, title: name };
    doc.nodes[`lock-${name}`] = {
      id: `lock-${name}`, type: 'locked', parentId: name, order: 0,
      properties: { label: `Locked ${name}`, prompt: 'Replay the line.', teaser: 'A public teaser.', lock },
    };
  };
  for (const [name, { game, mode, start, moves, passphrase }] of Object.entries(CASES)) {
    const lock = await createLock({ game, mode, blockId: `lock-${name}`, start, moves, passphrase, iterations: ITERATIONS.min });
    add(name, await sealContent(lock, `# Opened ${name}\n\nA [link](/about) and **bold** text. ${HOSTILE}`));
  }
  const broken = await sealContent(await createLock({ ...CASES['tictactoe-recall']!, blockId: 'lock-broken', iterations: ITERATIONS.min }), 'x');
  add('broken', { ...broken, kdf: { alg: 'PBKDF2-SHA256', iter: 1 } });
  return doc;
}

beforeAll(async () => {
  const runtime = coverage.enabled ? (await runtimeFiles({ sourcemap: true })).map((file) => ({ ...file, contentType: 'text/javascript; charset=utf-8' })) : puzzleRuntimeFiles();
  published = publishSite(await siteDocument(), { puzzleRuntime: runtime });
  if (!published.ok) throw new Error(published.errors.map((error) => error.message).join('\n'));
  for (const file of published.files) site.set(`/${file.path.replace(/\/?index\.html$/, '')}`, { body: file.content as string, type: file.contentType });
  try {
    if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
    browser = await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (skipBrowser) console.warn(`\n[runtime.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
    return;
  }
  server = createServer((request, response) => {
    const file = site.get(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (!file) return void response.writeHead(404).end();
    response.writeHead(200, { 'content-type': file.type, 'content-security-policy': CSP }).end(file.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await coverage.writeCoverage('puzzle-runtime.browser');
  await browser?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
});

beforeEach((context) => {
  if (browser) return;
  if (skipBrowser) return context.skip();
  throw new Error(
    `${engine} could not be launched, so the locked-content tests cannot run. Install it with `
    + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
    + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
  );
});

/** Each open page's uncaught errors and console errors, a CSP violation among them. */
const problems = new WeakMap<Page, string[]>();
/** The pages whose coverage is recorded: those that run script. */
const recorded = new WeakSet<Page>();

async function open(name: string, options: BrowserContextOptions = {}, base = origin): Promise<Page> {
  const page = await (await browser!.newContext(options)).newPage();
  const seen: string[] = [];
  problems.set(page, seen);
  page.on('pageerror', (error) => seen.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') seen.push(message.text()); });
  if (options.javaScriptEnabled !== false) {
    await coverage.startCoverage(page);
    recorded.add(page);
  }
  await page.goto(`${base}/${name}`);
  return page;
}

/** Closes the page, which must have logged no error and broken no policy. */
async function close(page: Page): Promise<void> {
  expect(problems.get(page)).toEqual([]);
  if (recorded.has(page)) await coverage.takeCoverage(page);
  await page.context().close();
}

const status = (page: Page) => page.locator('.pb-lock-status');
const content = (page: Page) => page.locator('.pb-lock-content');
const square = (page: Page, game: Game, cell: string) =>
  page.getByRole('grid').getByRole('button', { name: new RegExp(`^${VIEWS[game].cellName(cell)},`) });

/** Plays `moves` by pressing the squares each goes through, choosing a promotion's piece. */
async function playWithMouse(page: Page, game: Game, moves: readonly string[]): Promise<void> {
  for (const move of moves) {
    for (const cell of VIEWS[game].path(move)) await square(page, game, cell).click();
    if (game === 'chess' && move.length === 5) await page.getByRole('group', { name: 'Promote to' }).getByRole('button', { name: 'Queen' }).click();
    await expect.poll(() => page.locator('.pb-lock-moves li').last().textContent()).toBe(move);
  }
}

async function playTyped(page: Page, moves: readonly string[]): Promise<void> {
  for (const move of moves) {
    await page.getByRole('textbox', { name: /^Enter a move/ }).fill(move);
    await page.getByRole('textbox', { name: /^Enter a move/ }).press('Enter');
    await expect.poll(() => page.locator('.pb-lock-moves li').last().textContent()).toBe(move);
  }
}

async function unlockWith(page: Page, passphrase?: string): Promise<void> {
  if (passphrase !== undefined) await page.getByLabel('Passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock' }).click();
}

async function expectOpened(page: Page, name: string): Promise<void> {
  await expect.poll(() => content(page).locator('h1').textContent()).toBe(`Opened ${name}`);
  // Through the renderer's Markdown: the link kept, the HTML shown as text, no script link and no image.
  expect(await content(page).locator('a').evaluateAll((links) => links.map((link) => link.getAttribute('href')))).toEqual(['/about']);
  expect(await content(page).textContent()).toContain('<img src=x onerror="window.pwned=1">');
  expect(await content(page).locator('img').count()).toBe(0);
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
  expect(await status(page).textContent()).toBe('Unlocked.');
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(`Opened ${name}`);
  expect(await page.locator('.pb-lock-ui').count()).toBe(0);
}

async function axe(page: Page): Promise<string> {
  await page.evaluate(AXE_SOURCE);
  const results = (await page.evaluate((tags) => (window as unknown as { axe: { run(c: unknown, o: unknown): Promise<unknown> } }).axe.run(
    document, { runOnly: { type: 'tag', values: tags } },
  ), AXE_TAGS)) as AxeResults;
  return results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')})`).join('\n');
}

describe(`locked content in ${engine}`, () => {
  it('ships no plaintext: before unlocking, the page holds only the public text and the envelope', async () => {
    for (const name of Object.keys(CASES)) {
      const html = site.get(`/${name}`)!.body;
      expect(html).toContain('A public teaser.');
      expect(html).not.toContain(`Opened ${name}`);
      const { mode, passphrase } = CASES[name]!;
      if (passphrase) expect(html).not.toContain(passphrase);
      // A hidden-start lock's start is part of its secret.
      expect(html.includes('"start":')).toBe(mode === 'recall');
    }
    for (const file of published.files) expect(String(file.content)).not.toMatch(/Opened /);
  });

  it.each(['tictactoe-recall', 'checkers-recall'])('unlocks %s, played with the mouse', async (name) => {
    const page = await open(name);
    await expect.poll(() => page.locator('.pb-lock-help').textContent()).toContain('3 moves');
    await playWithMouse(page, CASES[name]!.game, CASES[name]!.moves);
    expect(await status(page).textContent()).toBe('Move 3 of 3: ' + CASES[name]!.moves[2] + '. All 3 moves played. Unlock when ready.');
    await unlockWith(page);
    await expectOpened(page, name);
    await close(page);
  });

  it('unlocks checkers in recall mode with typed moves', async () => {
    const page = await open('checkers-recall');
    await playTyped(page, ['11-15', '23-19']);
    await page.getByRole('textbox', { name: /^Enter a move/ }).fill('9-13x');
    await page.getByRole('textbox', { name: /^Enter a move/ }).press('Enter');
    await expect.poll(() => status(page).textContent()).toBe('“9-13x” is not a legal move here.');
    await playTyped(page, ['8-11']);
    await unlockWith(page);
    await expectOpened(page, 'checkers-recall');
    await close(page);
  });

  it('unlocks tic-tac-toe in hidden-start mode, set up on the board', async () => {
    const page = await open('tictactoe-hidden');
    await page.getByRole('radio', { name: 'X', exact: true }).check();
    await square(page, 'tictactoe', '0').click();
    await page.getByRole('radio', { name: 'O', exact: true }).check();
    await square(page, 'tictactoe', '4').click();
    expect(await status(page).textContent()).toBe('cell 4: O.');
    await page.getByRole('button', { name: 'Start playing' }).click();
    await playWithMouse(page, 'tictactoe', ['8']);
    await unlockWith(page);
    await expectOpened(page, 'tictactoe-hidden');
    await close(page);
  });

  it('unlocks checkers in hidden-start mode, the position typed and a multi-jump pressed square by square', async () => {
    const page = await open('checkers-hidden');
    await page.getByRole('textbox', { name: 'Position' }).fill('B:BK18:W28,15,14,7,6');
    await page.getByRole('button', { name: 'Use this position' }).click();
    expect(await status(page).textContent()).toBe('Position set.');
    expect(await square(page, 'checkers', '18').getAttribute('aria-label')).toBe('square 18, black king');
    await page.getByRole('button', { name: 'Start playing' }).click();
    await playWithMouse(page, 'checkers', CASES['checkers-hidden']!.moves);
    await unlockWith(page, 'crown');
    await expectOpened(page, 'checkers-hidden');
    await close(page);
  });

  it('unlocks chess in hidden-start mode, set up from the palette, with a promotion', async () => {
    const page = await open('chess-hidden');
    for (const [piece, cell] of [['Black king', 'a8'], ['White pawn', 'e7'], ['White king', 'a1']] as const) {
      await page.getByRole('radio', { name: piece, exact: true }).check();
      await square(page, 'chess', cell).click();
    }
    await page.getByRole('button', { name: 'Start playing' }).click();
    await playWithMouse(page, 'chess', ['e7e8q']);
    await unlockWith(page);
    await expectOpened(page, 'chess-hidden');
    await close(page);
  });

  it('unlocks chess in recall mode with the keyboard alone, announcing each move', async () => {
    const page = await open('chess-recall');
    await page.locator('.pb-lock-board').waitFor();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('a8, black rook');
    const keys = async (...presses: string[]) => { for (const key of presses) await page.keyboard.press(key); };
    const down = (n: number) => Array<string>(n).fill('ArrowDown');
    const up = (n: number) => Array<string>(n).fill('ArrowUp');
    await keys(...down(6), 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'Enter');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('e2, white pawn, selected');
    await keys(...up(2), 'Enter');
    await expect.poll(() => status(page).textContent()).toBe('Move 1 of 3: e2e4.');
    await keys(...up(3), 'Enter', 'Escape', 'Enter', ...down(2), 'Enter');
    await expect.poll(() => status(page).textContent()).toBe('Move 2 of 3: e7e5.');
    await keys(...down(4), 'End', 'ArrowLeft', 'Enter', ...up(2), 'ArrowLeft', 'Enter');
    await expect.poll(() => status(page).textContent()).toBe('Move 3 of 3: g1f3. All 3 moves played. Enter the passphrase and unlock.');
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).type)).toBe('password');
    await page.keyboard.type('fish tank');
    await page.keyboard.press('Enter');
    await expectOpened(page, 'chess-recall');
    await close(page);
  });

  it('refuses a wrong line and a wrong passphrase alike, without saying which was wrong', async () => {
    const page = await open('chess-recall');
    await playTyped(page, ['e2e4', 'e7e5', 'b1c3']);
    await unlockWith(page, 'fish tank');
    const wrongLine = 'That did not unlock it. Check the moves and the passphrase, then try again.';
    await expect.poll(() => status(page).textContent()).toBe(wrongLine);
    await page.getByRole('button', { name: 'Undo' }).click();
    await playTyped(page, ['g1f3']);
    await unlockWith(page, 'fish tanks');
    await expect.poll(() => status(page).textContent()).toBe(wrongLine);
    expect(await content(page).count()).toBe(0);
    await unlockWith(page, 'fish tank');
    await expectOpened(page, 'chess-recall');
    await close(page);
  });

  it('refuses a wrong hidden start like a wrong line, and starts over from the setup', async () => {
    const page = await open('tictactoe-hidden');
    const play = async () => {
      await page.getByRole('button', { name: 'Start playing' }).click();
      await playWithMouse(page, 'tictactoe', ['8']);
      await unlockWith(page);
    };
    await page.getByRole('radio', { name: 'X', exact: true }).check();
    await square(page, 'tictactoe', '0').click();
    await page.getByRole('radio', { name: 'O', exact: true }).check();
    await square(page, 'tictactoe', '3').click();
    await play();
    await expect.poll(() => status(page).textContent()).toBe('That did not unlock it. Check the position and the moves, then try again.');
    // Starting over keeps the setup, to be corrected: the O moves from cell 3 to cell 4.
    await page.getByRole('button', { name: 'Start over' }).click();
    await page.getByRole('radio', { name: 'Empty square', exact: true }).check();
    await square(page, 'tictactoe', '3').click();
    await page.getByRole('radio', { name: 'O', exact: true }).check();
    await square(page, 'tictactoe', '4').click();
    expect(await square(page, 'tictactoe', '0').getAttribute('aria-label')).toBe('cell 0, X');
    await play();
    await expectOpened(page, 'tictactoe-hidden');
    await close(page);
  });

  it('shows no board for a lock outside the format, and says it cannot be unlocked', async () => {
    const page = await open('broken');
    await expect.poll(() => page.locator('.pb-lock-note').textContent()).toBe('This content cannot be unlocked on this page.');
    expect(await page.locator('.pb-lock-board').count()).toBe(0);
    await close(page);
  });

  it('starts over after a wrong line in tic-tac-toe', async () => {
    const page = await open('tictactoe-recall');
    await playWithMouse(page, 'tictactoe', ['4', '0', '2']);
    await unlockWith(page);
    await expect.poll(() => status(page).textContent()).toBe('That did not unlock it. Check the moves, then try again.');
    await page.getByRole('button', { name: 'Start over' }).click();
    expect(await page.locator('.pb-lock-moves li').count()).toBe(0);
    await playWithMouse(page, 'tictactoe', CASES['tictactoe-recall']!.moves);
    await unlockWith(page);
    await expectOpened(page, 'tictactoe-recall');
    await close(page);
  });

  it('passes axe before and after unlocking', async () => {
    // axe is injected by Playwright, which the page's script policy would otherwise refuse.
    const page = await open('chess-hidden', { bypassCSP: true });
    await page.locator('.pb-lock-board').waitFor();
    expect(await axe(page)).toBe('');
    await page.getByRole('textbox', { name: 'Position' }).fill('k7/4P3/8/8/8/8/8/K7 w');
    await page.getByRole('button', { name: 'Use this position' }).click();
    await page.getByRole('button', { name: 'Start playing' }).click();
    await square(page, 'chess', 'e7').click();
    await square(page, 'chess', 'e8').click();
    expect(await axe(page)).toBe('');
    await page.getByRole('button', { name: 'Queen' }).click();
    await unlockWith(page);
    await expectOpened(page, 'chess-hidden');
    expect(await axe(page)).toBe('');
    await close(page);
  });

  it('keeps the public text and a note without JavaScript', async () => {
    const page = await open('chess-recall', { javaScriptEnabled: false });
    expect(await page.locator('.pb-lock-note').textContent()).toBe('Unlocking this needs JavaScript.');
    expect(await page.locator('.pb-lock-teaser').textContent()).toBe('A public teaser.');
    await close(page);
  });

  it('says why it cannot unlock over plain HTTP', async () => {
    const context = await browser!.newContext();
    for (const [path, file] of site) {
      await context.route(`http://published.test${path}`, (route) => route.fulfill({ body: file.body, contentType: file.type, headers: { 'content-security-policy': CSP } }));
    }
    const page = await context.newPage();
    await page.goto('http://published.test/tictactoe-recall');
    await expect.poll(() => page.locator('.pb-lock-note').textContent()).toBe('This content can only be unlocked when the page is opened over HTTPS.');
    expect(await page.locator('.pb-lock-board').count()).toBe(0);
    await context.close();
  });
});
