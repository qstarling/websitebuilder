/**
 * Locked content in the editor, in a real browser on the dev server like editor.browser.test.ts: adding a lock in each
 * mode on the published page's own board, opening it again by replaying the line or from a solution backup, refusing
 * a wrong replay, and never letting the content or the passphrase reach the saved document, the device's storage or
 * its earlier versions. It runs on every engine: Chromium by default, or the one PB_BROWSER names. Without the browser
 * every test fails, saying how to install it, unless SKIP_BROWSER=1 is set.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Browser, type Locator, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';

const ENGINES = { chromium, firefox, webkit };
const engine = (process.env.PB_BROWSER ?? 'chromium') as keyof typeof ENGINES;

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;

beforeAll(async () => {
  if (!(engine in ENGINES)) throw new Error(`PB_BROWSER is "${engine}"; use chromium, firefox or webkit.`);
  try {
    browser = await ENGINES[engine].launch();
  } catch (error) {
    launchError = error;
    if (process.env.SKIP_BROWSER === '1') console.warn(`\n[lock.browser.test] SKIPPED: ${engine} could not be launched and SKIP_BROWSER=1 is set.\n`);
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own, as each browser test file has (see editor.browser.test.ts).
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-lock-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('lock.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) {
    if (process.env.SKIP_BROWSER === '1') return context.skip();
    throw new Error(
      `${engine} could not be launched, so the locked content browser tests cannot run. Install it with `
      + `\`pnpm exec playwright install ${engine}\`, or set SKIP_BROWSER=1 to skip them.\n`
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await startCoverage(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
  await page?.context().close();
});

const canvas = () => page.frameLocator('iframe[title="Page canvas"]');
const saved = () => expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
const adding = () => page.getByRole('dialog', { name: 'Add locked content' });
const editing = () => page.getByRole('dialog', { name: 'Edit locked content' });
/** After Lock: the dialog says so, with focus on that unless it moved meanwhile, and Done closes it. */
async function done(dialog: Locator, focused = true): Promise<void> {
  if (focused) await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Locked');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await dialog.waitFor({ state: 'detached' });
}
const square = (scope: Locator, name: string) => scope.getByRole('grid').getByRole('button', { name: new RegExp(`^${name},`) });

/** Presses the cells of each move on the board in `scope`, choosing a queen for a promotion. */
async function play(scope: Locator, moves: readonly string[]): Promise<void> {
  for (const move of moves) {
    const cells = /^\d$/.test(move) ? [`cell ${move}`] : [move.slice(0, 2), move.slice(2, 4)];
    for (const cell of cells) await square(scope, cell).click();
    if (move.length === 5) await scope.getByRole('group', { name: 'Promote to' }).getByRole('button', { name: 'Queen' }).click();
    await expect.poll(() => scope.locator('.pb-lock-moves li').last().textContent()).toBe(move);
  }
}

/** Everything the page keeps on the device: localStorage, and every IndexedDB store (the earlier versions among them). */
const stored = () => page.evaluate(async () => {
  const parts: string[] = Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`);
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name!);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const store of db.objectStoreNames) {
      const values = await new Promise<unknown[]>((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      parts.push(JSON.stringify(values));
    }
    db.close();
  }
  return parts.join('\n');
});

/** The saved document's locked node, read from the project in localStorage. */
const savedLock = () => page.evaluate(() => {
  for (const key of Object.keys(localStorage)) {
    const match = /"type":"locked"/.test(localStorage.getItem(key) ?? '') ? JSON.parse(localStorage.getItem(key)!) : null;
    const nodes = (match?.doc ?? match)?.nodes as Record<string, { type: string; properties: { label: string; lock: { salt: string; content: { iv: string } } } }> | undefined;
    const node = nodes && Object.values(nodes).find((candidate) => candidate.type === 'locked');
    if (node) return node.properties;
  }
  return null;
});

async function addRecallLock(content: string): Promise<void> {
  await page.getByRole('button', { name: '+ locked content' }).click();
  const dialog = adding();
  await dialog.getByLabel(/^Label/).fill('Secret recipe');
  await dialog.getByLabel(/^Prompt/).fill('Replay our first game.');
  await dialog.getByLabel(/^Teaser/).fill('Grandma’s favourite.');
  await dialog.getByLabel('Game', { exact: true }).selectOption('tictactoe');
  await dialog.getByRole('button', { name: 'Start playing' }).click();
  await play(dialog, ['4', '0', '8']);
  await dialog.getByLabel('Locked content').fill(content);
  await expect.poll(() => dialog.locator('.lock-preview h1').textContent()).toBe('Pancakes');
  await dialog.getByRole('button', { name: 'Lock', exact: true }).click();
  await done(dialog);
}

describe('locked content in the editor', () => {
  it('adds a recall lock, keeps its content out of everything saved, and opens it again only by replaying the line', async () => {
    await addRecallLock('# Pancakes\n\nSECRET-MARKER: two eggs.');
    await saved();
    // The canvas shows the public text, marked as locked; nothing saved holds the content.
    const block = canvas().locator('.pb-locked');
    await expect.poll(() => block.locator('.pb-lock-label').textContent()).toBe('Secret recipe');
    expect(await block.locator('.pb-lock-note').isVisible()).toBe(false);
    const first = (await savedLock())!;
    expect(first.label).toBe('Secret recipe');
    expect(await stored()).not.toContain('SECRET-MARKER');

    // A wrong line does not open it, and says nothing about which move was wrong.
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    await play(editing(), ['4', '0', '2']);
    await editing().getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect.poll(() => editing().locator('.pb-lock-status').textContent()).toBe('That did not unlock it. Check the moves, then try again.');
    expect(await editing().getByLabel('Locked content').count()).toBe(0);

    // The right one opens it to edit; locking again draws a fresh salt and IV.
    await editing().getByRole('button', { name: 'Start over' }).click();
    await play(editing(), ['4', '0', '8']);
    await editing().getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect.poll(() => editing().getByLabel('Locked content').inputValue()).toBe('# Pancakes\n\nSECRET-MARKER: two eggs.');
    await editing().getByLabel('Locked content').fill('# Pancakes\n\nSECRET-MARKER: three eggs.');
    await editing().getByRole('button', { name: 'Lock again' }).click();
    await done(editing());
    await saved();
    const second = (await savedLock())!;
    expect(second.lock.salt).not.toBe(first.lock.salt);
    expect(second.lock.content.iv).not.toBe(first.lock.content.iv);
    expect(await stored()).not.toContain('SECRET-MARKER');

    // Locked again, it opens with the same line, to the edited content.
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    await play(editing(), ['4', '0', '8']);
    await editing().getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect.poll(() => editing().getByLabel('Locked content').inputValue()).toContain('three eggs');
  });

  it('adds a hidden-start lock with a passphrase, and opens it from the solution backup it downloaded', async () => {
    await page.getByRole('button', { name: '+ locked content' }).click();
    const dialog = adding();
    await dialog.getByLabel(/^Label/).fill('Endgame');
    await dialog.getByLabel('Game', { exact: true }).selectOption('chess');
    await dialog.getByRole('radio', { name: /^Hidden start/ }).check();
    for (const [piece, cell] of [['Black king', 'a8'], ['White pawn', 'e7'], ['White king', 'a1']] as const) {
      await dialog.getByRole('radio', { name: piece, exact: true }).check();
      await square(dialog, cell).click();
    }
    await dialog.getByRole('button', { name: 'Start playing' }).click();
    await play(dialog, ['e7e8q']);
    await dialog.getByLabel(/^Passphrase/).fill('PASS-MARKER');
    await expect.poll(() => dialog.locator('.lock-strength').first().textContent()).toMatch(/^Weak/);
    await dialog.getByLabel(/^Passphrase/).fill('PASS-MARKER violet lantern harbour');
    await expect.poll(() => dialog.locator('.lock-strength').first().textContent()).toMatch(/^Fair/);
    await dialog.getByLabel('Locked content').fill('The SECRET-MARKER is under the stairs.');
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download solution backup' }).click();
    const file = await (await download).path();
    expect((await download).suggestedFilename()).toBe('endgame.pblock.json');
    const backup = await readFile(file, 'utf8');
    expect(JSON.parse(backup)).toMatchObject({ format: 'pb-lock-solution', game: 'chess', mode: 'hidden-start', start: 'k7/4P3/8/8/8/8/8/K7 w - - 0 1', moves: ['e7e8q'] });
    expect(backup).not.toContain('PASS-MARKER');
    await dialog.getByRole('button', { name: 'Lock', exact: true }).click();
    // Once locked, the dialog offers the backup again, the same file; the content and the passphrase are gone from it.
    await dialog.getByRole('heading', { name: 'Locked', exact: true }).waitFor();
    expect(await dialog.getByLabel('Locked content').count()).toBe(0);
    const again = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download solution backup' }).click();
    expect(await readFile(await (await again).path(), 'utf8')).toBe(backup);
    await done(dialog, false);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain('SECRET-MARKER');
    await saved();
    const stored1 = await stored();
    for (const secret of ['SECRET-MARKER', 'PASS-MARKER', 'k7/4P3']) expect(stored1).not.toContain(secret);

    // The backup with a wrong passphrase reads like any wrong attempt; with the right one it opens.
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    const fromBackup = editing().getByRole('group', { name: 'Or use a solution backup' });
    await fromBackup.getByLabel('Solution backup file').setInputFiles(file);
    await fromBackup.getByLabel(/^Passphrase/).fill('wrong');
    await fromBackup.getByRole('button', { name: 'Unlock with the backup' }).click();
    await expect.poll(() => editing().locator('.pb-lock-status').textContent()).toBe('That did not unlock it. Check the position, the moves and the passphrase, then try again.');
    await fromBackup.getByLabel(/^Passphrase/).fill('PASS-MARKER violet lantern harbour');
    await fromBackup.getByRole('button', { name: 'Unlock with the backup' }).click();
    await expect.poll(() => editing().getByLabel('Locked content').inputValue()).toBe('The SECRET-MARKER is under the stairs.');
    expect(await editing().getByLabel(/^Passphrase/).inputValue()).toBe('PASS-MARKER violet lantern harbour');
  });

  it('refuses a backup of another block, and a lock without a label or a line', async () => {
    await addRecallLock('# Pancakes\n\nSECRET-MARKER');
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    const fromBackup = editing().getByRole('group', { name: 'Or use a solution backup' });
    const other = JSON.stringify({ format: 'pb-lock-solution', v: 1, blockId: 'locked-9', game: 'tictactoe', mode: 'recall', start: '.........:x', moves: ['4', '0', '8'] });
    await fromBackup.getByLabel('Solution backup file').setInputFiles({ name: 'other.pblock.json', mimeType: 'application/json', buffer: Buffer.from(other) });
    await fromBackup.getByRole('button', { name: 'Unlock with the backup' }).click();
    await expect.poll(() => editing().locator('.pb-lock-status').textContent()).toBe('This backup is for another locked block.');
    await editing().getByRole('button', { name: 'Close' }).click();

    await page.getByRole('button', { name: '+ locked content' }).click();
    await adding().getByRole('button', { name: 'Lock', exact: true }).click();
    await expect.poll(() => adding().locator('.lock-note').textContent()).toBe('Give the block a label: it is its name on the page and for screen readers.');
    await adding().getByLabel(/^Label/).fill('Second');
    await adding().getByRole('button', { name: 'Lock', exact: true }).click();
    await expect.poll(() => adding().locator('.lock-note').textContent()).toBe('Set up the position and start playing, then play the line.');
    await adding().getByRole('button', { name: 'Start playing' }).click();
    await adding().getByRole('button', { name: 'Lock', exact: true }).click();
    await expect.poll(() => adding().locator('.lock-note').textContent()).toBe('Play at least one move: the line is the key.');
    await play(adding(), ['e2e4']);
    await adding().getByLabel('Locked content').fill('![x](https://example.com/x.png)');
    await adding().getByRole('button', { name: 'Lock', exact: true }).click();
    await expect.poll(() => adding().locator('.lock-note').textContent()).toBe('Locked content is text only: remove the images from it.');
  });

  it('cancels a lock while its key is derived, and a dialog closed meanwhile adds nothing', async () => {
    // Slow the key derivation down, so there is time to cancel it.
    await page.evaluate(() => {
      const derive = crypto.subtle.deriveBits.bind(crypto.subtle);
      crypto.subtle.deriveBits = (...args) => new Promise((resolve) => setTimeout(resolve, 1500)).then(() => derive(...args));
    });
    await page.getByRole('button', { name: '+ locked content' }).click();
    const dialog = adding();
    await dialog.getByLabel(/^Label/).fill('Slow');
    await dialog.getByRole('button', { name: 'Start playing' }).click();
    await play(dialog, ['e2e4']);
    await dialog.getByLabel('Locked content').fill('SECRET-MARKER');
    await dialog.getByRole('button', { name: 'Lock', exact: true }).click();
    // While it derives: a progress bar, the fields disabled, and Cancel with focus.
    await dialog.getByRole('progressbar', { name: 'Deriving the key' }).waitFor();
    expect(await dialog.getByLabel('Locked content').isDisabled()).toBe(true);
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Cancel locking');
    await page.keyboard.press('Enter');
    await expect.poll(() => dialog.locator('.lock-note').textContent()).toBe('Cancelled: nothing was locked.');
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Lock');
    expect(await dialog.getByLabel('Locked content').inputValue()).toBe('SECRET-MARKER');

    // Escape while it derives asks first, as nothing is locked yet; discarded, the key that comes after adds nothing.
    await dialog.getByRole('button', { name: 'Lock', exact: true }).click();
    await dialog.getByRole('progressbar').waitFor();
    await page.keyboard.press('Escape');
    await dialog.getByRole('alert').getByRole('button', { name: 'Discard and close' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.waitForTimeout(2500);
    expect(await canvas().locator('.pb-locked').count()).toBe(0);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain('SECRET-MARKER');
  });

  it('asks before closing with changes not yet locked, and only then', async () => {
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('name') ?? document.activeElement?.textContent);
    // Nothing changed: Escape closes it.
    await page.getByRole('button', { name: '+ locked content' }).click();
    await adding().getByRole('button', { name: 'Start playing' }).waitFor();
    await page.keyboard.press('Escape');
    await adding().waitFor({ state: 'detached' });

    await page.getByRole('button', { name: '+ locked content' }).click();
    const dialog = adding();
    const content = dialog.getByLabel('Locked content');
    // Spellcheck is off, so a browser's enhanced spellcheck does not send the content away.
    expect(await content.getAttribute('spellcheck')).toBe('false');
    await content.fill('SECRET-MARKER');
    await page.keyboard.press('Escape');
    const ask = dialog.getByRole('alert');
    await expect.poll(focused).toBe('Keep editing');
    // Escape again, which the browser may not let be cancelled, leaves it asking.
    await page.keyboard.press('Escape');
    await expect.poll(focused).toBe('Keep editing');
    expect(await ask.textContent()).toContain('Close without locking?');
    await ask.getByRole('button', { name: 'Keep editing' }).click();
    await ask.waitFor({ state: 'detached' });
    expect(await focused()).toBe('lock-content');
    expect(await content.inputValue()).toBe('SECRET-MARKER');
    // Taken out again, there is nothing to lose.
    await content.fill('');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'detached' });

    // A line played asks too; discarded, nothing is added.
    await page.getByRole('button', { name: '+ locked content' }).click();
    await adding().getByRole('button', { name: 'Start playing' }).click();
    await play(adding(), ['e2e4']);
    await adding().getByRole('button', { name: 'Close' }).click();
    await adding().getByRole('alert').getByRole('button', { name: 'Discard and close' }).click();
    await adding().waitFor({ state: 'detached' });
    expect(await canvas().locator('.pb-locked').count()).toBe(0);

    // An opened lock asks only once something in it changes: here its passphrase.
    await addRecallLock('# Pancakes\n\nSECRET-MARKER');
    for (const change of [false, true]) {
      await page.getByRole('button', { name: 'Unlock to edit' }).click();
      await play(editing(), ['4', '0', '8']);
      await editing().getByRole('button', { name: 'Unlock', exact: true }).click();
      await editing().getByLabel(/^Passphrase/).waitFor();
      if (change) await editing().getByLabel(/^Passphrase/).fill('violet lantern harbour');
      await page.keyboard.press('Escape');
      if (change) await editing().getByRole('alert').getByRole('button', { name: 'Discard and close' }).click();
      await editing().waitFor({ state: 'detached' });
    }
  });

  it('says when the board does not load, with Retry, and loads it after a reload', async () => {
    const rules = (game: string) => `**/puzzle-lock/dist/rules/${game}.js*`;
    const unavailable = 'The board could not load. Check the connection, then retry. If it still does not load, reload the page.';
    await page.route(rules('chess'), (route) => route.abort());
    await page.getByRole('button', { name: '+ locked content' }).click();
    const failed = adding().getByRole('alert');
    await expect.poll(() => failed.locator('p').textContent()).toBe(unavailable);
    // Failing again, focus stays on Retry. The clicked button keeps focus until the retry replaces it, so wait for that.
    const first = await failed.getByRole('button', { name: 'Retry' }).elementHandle();
    await first!.click();
    await expect.poll(() => first!.evaluate((button) => button.isConnected)).toBe(false);
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Retry');
    // Chromium keeps a failed module load for the life of the page (WebKit and Firefox retry it), so a reload is what
    // reliably brings the board back, as the alert says.
    await page.unroute(rules('chess'));
    await adding().getByRole('button', { name: 'Close' }).click();
    await page.reload();
    await page.getByRole('button', { name: '+ locked content' }).click();
    await adding().getByRole('button', { name: 'Start playing' }).waitFor();
    expect(await failed.count()).toBe(0);
    await adding().getByRole('button', { name: 'Close' }).click();

    // Unlocking to edit after a reload, whose page has not loaded the game's rules yet: the backup is off until the
    // board loads. Selected from the layers list, as the other reload tests do.
    await addRecallLock('# Pancakes\n\nSECRET-MARKER');
    await saved();
    const unlock = async () => {
      await page.locator('.layer-item', { hasText: 'Secret recipe' }).click();
      await page.getByRole('button', { name: 'Unlock to edit' }).click();
    };
    await page.reload();
    await page.route(rules('tictactoe'), (route) => route.abort());
    await unlock();
    await expect.poll(() => editing().getByRole('alert').locator('p').textContent()).toBe(unavailable);
    expect(await editing().getByLabel('Solution backup file').isDisabled()).toBe(true);
    await page.unroute(rules('tictactoe'));
    await page.reload();
    await unlock();
    await play(editing(), ['4', '0', '8']);
  });

  it('turns Duplicate and Detach off for a locked block, saying why', async () => {
    await addRecallLock('# Pancakes\n\nSECRET-MARKER');
    const duplicate = page.getByRole('button', { name: 'Duplicate', exact: true });
    expect(await duplicate.isDisabled()).toBe(true);
    const reason = await duplicate.getAttribute('aria-describedby');
    expect(await page.locator(`[id="${reason}"]`).textContent()).toBe('Duplicate is off: this contains a locked block, which cannot be copied yet.');

    // Made a component (which keeps the block's id), its instance cannot be detached, which would copy the block.
    await page.getByRole('button', { name: 'Make component' }).click();
    const detach = page.getByRole('button', { name: 'Detach', exact: true });
    await detach.waitFor();
    expect(await detach.isDisabled()).toBe(true);
    const why = await detach.getAttribute('aria-describedby');
    expect(await page.locator(`[id="${why}"]`).textContent()).toBe('Detach is off: the component contains a locked block, which cannot be copied yet.');
  });

  it('refuses a backup file too large to be one, without reading it', async () => {
    await addRecallLock('# Pancakes\n\nSECRET-MARKER');
    await page.getByRole('button', { name: 'Unlock to edit' }).click();
    const fromBackup = editing().getByRole('group', { name: 'Or use a solution backup' });
    await editing().locator('.pb-lock-board').waitFor();
    await fromBackup.getByLabel('Solution backup file').setInputFiles({ name: 'big.json', mimeType: 'application/json', buffer: Buffer.alloc(64 * 1024, 32) });
    await expect.poll(() => editing().locator('.pb-lock-status').textContent()).toBe('This file is not a solution backup: it is too large.');
    expect(await fromBackup.getByRole('button', { name: 'Unlock with the backup' }).isDisabled()).toBe(true);
  });
});
