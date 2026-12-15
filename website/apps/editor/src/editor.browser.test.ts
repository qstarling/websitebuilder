/**
 * The editor in a real browser: starts Vite on this app and drives it with Playwright's Chromium.
 * Needs Chromium (`pnpm exec playwright install chromium`). Without it every test fails, saying how
 * to install it, unless SKIP_BROWSER=1 is set: then they are skipped, with a notice saying so.
 */
import { fileURLToPath } from 'node:url';
import { createEmptyDocument, SCHEMA_VERSION } from '@portfolio-blog/document';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { recordStatus } from './test/browser-status';
import { throttle } from './test/browser-throttle';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCoverage, takeCoverage, writeCoverage } from '../test/browser-coverage';
import { nestedComponents } from './test-documents';

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let launchError: unknown;
let url = '';
let page: Page;

const skipBrowser = process.env.SKIP_BROWSER === '1';

beforeAll(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    launchError = error;
    if (skipBrowser) {
      console.warn(
        '\n[editor.browser.test] SKIPPED: Chromium could not be launched and SKIP_BROWSER=1 is set, so the '
        + 'editor browser tests did not run.\n  Install it with `pnpm exec playwright install chromium`.\n',
      );
    }
    return;
  }
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    // A dependency cache of its own: the browser test files run at once, each with a dev server, and servers
    // sharing one cache replace each other's optimized dependencies while pages are loading them.
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-editor-test', import.meta.url)),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

afterAll(async () => {
  await writeCoverage('editor.browser');
  await browser?.close();
  await server?.close();
});

beforeEach(async (context) => {
  if (!browser) {
    if (skipBrowser) {
      context.skip();
      return;
    }
    // A skip that prints nothing reads as a pass, so a missing browser fails unless asked otherwise.
    throw new Error(
      'Chromium could not be launched, so the editor browser tests cannot run. Install it with '
      + '`pnpm exec playwright install chromium`, or set SKIP_BROWSER=1 to skip them.\n'
      + `Launch error: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
    );
  }
  // A context of its own per test, so a test can open a second tab on the same storage.
  page = await (await browser.newContext()).newPage();
  await startCoverage(page);
  await throttle(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
});

afterEach(async () => {
  if (page) await takeCoverage(page);
  await page?.context().close();
});

/** The Content panel's input for property `key` of the selected element. */
const contentInput = (key: string) => page.locator(`.property-section input[name="${key}"]`);
/** The page canvas: the sandboxed frame the rendered page is shown in. */
const canvas = () => page.frameLocator('iframe[title="Page canvas"]');
/** The files the publish dialog lists, once publishing (which fetches its engine first) has reported. */
async function publishedFiles(): Promise<string[]> {
  await page.getByTestId('publish-files').locator('li').first().waitFor();
  return page.getByTestId('publish-files').locator('li').allTextContents();
}
const focusedValue = () => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value ?? null);

describe('editor', () => {
  it('keeps focus in a Content field while typing (H1)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.click();
    await input.press('End');
    await page.keyboard.type('XYZ');

    await expect.poll(() => input.inputValue()).toBe('Avery StoneXYZ');
    expect(await input.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await focusedValue()).toBe('Avery StoneXYZ');
    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('Avery StoneXYZ');
  });

  it('marks a rejected edit, then puts the saved value back (M2)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const level = contentInput('level');
    await level.fill('abc');
    await expect.poll(() => level.getAttribute('aria-invalid')).toBe('true');
    expect(await page.getByRole('alert').textContent()).toBe('Not saved: enter a number.');

    // Leaving the field reverts it to what is saved and says so.
    await level.blur();
    await expect.poll(() => level.inputValue()).toBe('1');
    expect(await page.getByRole('alert').textContent()).toMatch(/last saved value/i);
    expect(await canvas().locator('h1[data-node-id="name"]').count()).toBe(1);
  });

  it('lists only text and number properties (M3)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const names = await page.locator('.property-section:not(.style-section) input[name]').evaluateAll((inputs) => inputs.map((input) => input.getAttribute('name')));
    expect(names).toEqual(['text', 'level']);
  });

  it('changes a style for wider screens only, and Undo puts it back', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const heading = canvas().locator('[data-node-id="name"]');
    const fontSize = () => heading.evaluate((el) => getComputedStyle(el).fontSize);
    const size = page.locator('.style-section input[name="style-font-size-custom"]');
    expect(await size.inputValue()).toBe('72');
    // At the desktop width the edit is saved for this breakpoint and up, not for phones.
    await page.getByRole('button', { name: 'Desktop' }).click();
    await size.fill('60');
    await expect.poll(fontSize).toBe('60px');
    await page.getByRole('button', { name: 'Mobile' }).click();
    await expect.poll(fontSize).toBe('72px');
    await page.getByRole('button', { name: 'Desktop' }).click();
    await expect.poll(fontSize).toBe('60px');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(fontSize).toBe('72px');
  });

  it('keeps a wider override when the size for every screen is changed on Mobile', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const heading = canvas().locator('[data-node-id="name"]');
    const fontSize = () => heading.evaluate((el) => getComputedStyle(el).fontSize);
    const size = page.locator('.style-section input[name="style-font-size-custom"]');
    await page.getByRole('button', { name: 'Desktop' }).click();
    await size.fill('60');
    await expect.poll(fontSize).toBe('60px');
    await page.getByRole('button', { name: 'Mobile' }).click();
    await expect.poll(fontSize).toBe('72px');
    // The frame narrows with a transition from md's 768px, so the canvas shows base a frame before the editor's
    // resize observer does: wait until the Style panel edits at base, at the final width.
    await expect.poll(() => page.locator('.style-section h3 small').textContent()).toBe('Editing base · 390px');
    await size.fill('48');
    await expect.poll(fontSize).toBe('48px');
    await page.getByRole('button', { name: 'Desktop' }).click();
    await expect.poll(fontSize).toBe('60px');
  });

  it('keeps "Change every size" ticked while editing one element, and clears it for another', async () => {
    await page.getByRole('button', { name: 'Desktop' }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const allSizes = page.locator('.style-section input[name="style-all-sizes"]');
    await allSizes.check();
    await page.locator('.style-section input[name="style-font-size-custom"]').fill('60');
    await expect.poll(() => canvas().locator('[data-node-id="name"]').evaluate((el) => getComputedStyle(el).fontSize)).toBe('60px');
    expect(await allSizes.isChecked()).toBe(true);
    await page.getByRole('button', { name: 'Brand System' }).click();
    await expect.poll(() => allSizes.isChecked()).toBe(false);
  });

  it('applies a theme color token, and refuses a value the renderer would drop', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const heading = canvas().locator('[data-node-id="name"]');
    await page.locator('.style-section select[name="style-color"]').selectOption('primary');
    await expect.poll(() => heading.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 90, 54)');

    await page.locator('.style-section select[name="style-background"]').selectOption({ label: 'Custom…' });
    const custom = page.locator('.style-section input[name="style-background-custom"]');
    await custom.fill('url(https://example.com/x.png)');
    await expect.poll(() => page.locator('.style-section .field-error').textContent()).toContain('not a safe CSS value');
    expect(await heading.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
  });

  it('edits theme tokens with a live canvas, one undo step per field, and saves them', async () => {
    const themeTab = page.getByRole('tab', { name: 'Theme' });
    await themeTab.click();
    const heading = canvas().locator('[data-node-id="name"]');
    const hero = canvas().locator('[data-node-id="hero"]');

    const serif = page.locator('input[name="token-fontFamily-serif"]');
    await serif.fill('"Courier New", monospace');
    await expect.poll(() => heading.evaluate((el) => getComputedStyle(el).fontFamily)).toContain('Courier New');

    const xxl = page.locator('input[name="token-spacing-xxl"]');
    await xxl.fill('60');
    await expect.poll(() => hero.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe('60px');

    // A value the renderer would skip is refused, and the canvas keeps the last good one.
    await serif.fill('Georgia; } body { display: none');
    await expect.poll(() => page.locator('.theme-editor .field-error').textContent()).toContain('not a safe CSS value');
    expect(await heading.evaluate((el) => getComputedStyle(el).fontFamily)).toContain('Courier New');
    await serif.blur();
    await expect.poll(() => serif.inputValue()).toBe('"Courier New", monospace');

    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = JSON.parse((await page.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project');
      return localStorage.getItem(`portfolio-builder-project:${id}`);
    }))!);
    expect(stored.tokens.typography.fontFamily.serif).toBe('"Courier New", monospace');
    expect(stored.tokens.spacing.xxl).toBe(60);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => hero.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe('48px');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => heading.evaluate((el) => getComputedStyle(el).fontFamily)).toContain('Georgia');
    await expect.poll(() => serif.inputValue()).toBe('Georgia, Cambria, serif');
  });

  it('offers edited radius, shadow and custom color tokens in the Style panel', async () => {
    await page.getByRole('tab', { name: 'Theme' }).click();
    await page.locator('input[name="token-new-name"]').fill('brandBlue');
    await page.locator('input[name="token-new-value"]').fill('#0044ff');
    await page.locator('.token-add').getByRole('button', { name: 'Add' }).click();
    await expect.poll(() => page.locator('input[name="token-colors-brandBlue"]').inputValue()).toBe('#0044ff');
    await page.locator('input[name="token-new-name"]').fill('brand-blue');
    await page.locator('.token-add').getByRole('button', { name: 'Add' }).click();
    await expect.poll(() => page.locator('.token-add .field-error').textContent()).toContain('already a color called brandBlue');

    // Selecting an element shows its properties again.
    await canvas().locator('[data-node-id="project-card"]').click({ position: { x: 5, y: 5 } });
    await expect.poll(() => page.getByRole('tab', { name: 'Properties' }).getAttribute('aria-selected')).toBe('true');
    const card = canvas().locator('[data-node-id="project-card"]');
    await page.locator('.style-section select[name="style-background"]').selectOption('brandBlue');
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 68, 255)');
    await page.locator('.style-section select[name="style-border-radius"]').selectOption('md');
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe('8px');
    await page.locator('.style-section select[name="style-box-shadow"]').selectOption('lg');
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('32px');

    await page.getByRole('tab', { name: 'Theme' }).click();
    await page.locator('input[name="token-radii-md"]').fill('20');
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe('20px');
    await page.locator('input[name="token-colors-brandBlue"]').fill('#ff0000');
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 0, 0)');
    // A color an element uses cannot be removed out from under it.
    await expect.poll(() => page.getByRole('button', { name: 'Remove brand blue' }).isDisabled()).toBe(true);
  });

  it('edits padding per side and lists other properties for editing', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await page.locator('.style-section input[name="style-margin-top"]').fill('md');
    const heading = canvas().locator('[data-node-id="name"]');
    await expect.poll(() => heading.evaluate((el) => getComputedStyle(el).marginTop)).toBe('16px');
    const maxWidth = page.locator('.style-section input[name="style-max-width"]');
    expect(await maxWidth.inputValue()).toBe('650');
    await maxWidth.fill('400');
    await expect.poll(() => heading.evaluate((el) => getComputedStyle(el).maxWidth)).toBe('400px');
  });

  it('animates an element: creates, previews, edits and deletes a timeline, and saves it', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const heading = canvas().locator('[data-node-id="name"]');
    const animationName = () => heading.evaluate((el) => getComputedStyle(el).animationName);
    const panel = page.locator('.animation-section');
    // The canvas holds the page's own animations still, so it measures where the layout puts each box.
    expect(await animationName()).toBe('none');

    await panel.locator('select[name="animation-add"]').selectOption({ label: 'New fade' });
    await expect.poll(() => panel.locator('select[name="animation-trigger-0"]').inputValue()).toBe('in-view');
    const duration = panel.locator('input[name="timeline-duration"]');
    await duration.fill('3000');
    await duration.blur();
    // Each saved edit replays the timeline on the canvas.
    await expect.poll(animationName).toMatch(/^pb-preview-\d+$/);

    const easing = panel.locator('input[name="timeline-easing"]');
    await easing.fill('bounce');
    await easing.blur();
    await expect.poll(() => panel.locator('.field-error').textContent()).toContain('Not saved');
    // A heading cannot start a click: the row says so, politely announced, and the warnings list does not repeat it.
    await panel.locator('select[name="animation-trigger-0"]').selectOption('click');
    await expect.poll(() => panel.locator('[aria-live="polite"]').getByText('A click needs a button without a link.').count()).toBe(1);
    expect(await panel.locator('.animation-warnings').count()).toBe(0);
    await panel.locator('select[name="animation-trigger-0"]').selectOption('hover');

    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = JSON.parse((await page.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project');
      return localStorage.getItem(`portfolio-builder-project:${id}`);
    }))!);
    const [animation] = stored.nodes.name.animations;
    expect(animation.trigger).toBe('hover');
    expect(stored.animations[animation.timelineId]).toMatchObject({ type: 'fade', duration: 3000, easing: 'ease-out' });

    await panel.getByRole('button', { name: 'Delete timeline' }).click();
    await expect.poll(() => panel.locator('.animation-row').count()).toBe(0);
    await expect.poll(animationName).toBe('none');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => panel.locator('select[name="animation-trigger-0"]').inputValue()).toBe('hover');
  });

  it('undoes and redoes an edit (M5)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.fill('Someone Else');
    const heading = canvas().locator('[data-node-id="name"]');
    await expect.poll(() => heading.textContent()).toBe('Someone Else');

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => heading.textContent()).toBe('Avery Stone');
    expect(await input.inputValue()).toBe('Avery Stone');

    await page.getByRole('button', { name: 'Redo' }).click();
    await expect.poll(() => heading.textContent()).toBe('Someone Else');
  });

  it('asks before Import replaces the document, and the import can be undone (M5)', async () => {
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    await dialog.locator('textarea').fill(emptySiteJson());
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    // The first press only warns.
    expect(await dialog.getByRole('alert').textContent()).toMatch(/replaces the current document/i);
    expect(await page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);

    await dialog.getByRole('button', { name: 'Replace document' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    await expect.poll(() => page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(0);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);
  });

  it('says why a pasted document cannot be imported (M2)', async () => {
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    const textarea = dialog.locator('textarea');
    const importButton = dialog.getByRole('button', { name: 'Import', exact: true });

    await textarea.fill('{ not json');
    await importButton.click();
    expect(await dialog.getByRole('alert').textContent()).toBe('Nothing was imported: this is not valid JSON.');

    const { nodes: _nodes, ...withoutNodes } = createEmptyDocument();
    await textarea.fill(JSON.stringify(withoutNodes));
    await importButton.click();
    expect(await dialog.getByRole('alert').textContent()).toMatch(/^Nothing was imported: nodes is required\./);
    expect(await page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(1);
  });

  it('saves to localStorage once typing pauses (M4)', async () => {
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    const input = contentInput('text');
    await input.click();
    await input.press('End');
    await page.keyboard.type('!!');
    expect(await page.locator('.status').textContent()).toMatch(/saving/i);
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = await page.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project');
      return localStorage.getItem(`portfolio-builder-project:${id}`);
    });
    expect(JSON.parse(stored!).nodes.name.properties.text).toBe('Avery Stone!!');
  });

  it('creates, switches between, renames and deletes projects', async () => {
    const projectsButton = page.getByRole('button', { name: /^Projects/ });
    const dialog = page.getByRole('dialog', { name: 'Projects' });
    await projectsButton.click();
    await dialog.getByRole('button', { name: 'New blank project' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    // A blank project has one empty page and no undo history from the other project.
    expect(await page.getByRole('button', { name: 'Avery Stone' }).count()).toBe(0);
    expect(await page.getByText('No elements on this page.').count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(true);
    await page.getByRole('button', { name: '+ heading' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);

    // Rename it.
    await projectsButton.click();
    const blankRow = dialog.locator('.project-row.current');
    await blankRow.getByRole('button', { name: 'Rename' }).click();
    await dialog.getByLabel('Project name').fill('Blog');
    await dialog.getByLabel('Project name').press('Enter');
    await expect.poll(() => blankRow.locator('strong').textContent()).toBe('Blog');
    expect(await page.title()).toBe('Blog · Portfolio Builder');

    // Switch back to the sample, which kept its content.
    await dialog.locator('.project-row', { hasText: 'My site' }).getByRole('button', { name: 'Open' }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();

    // A reload reopens the project that was open last.
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();

    // Delete the other project, with one press: it goes to Recently deleted.
    await deleteProject(page, 'Blog');
    await expect.poll(() => dialog.locator('.project-row').count()).toBe(1);
  });

  it('stops saving when another tab deletes the open project, and keeps the work as a new project (M2)', async () => {
    const other = await openSecondTab();
    // The other tab deletes the only project, which opens a new blank one there.
    await deleteProject(other, 'My site');
    await expect.poll(() => other.title()).toBe('Untitled project · Portfolio Builder');

    // This tab says so at once, and an edit here is not reported as saved.
    await expect.poll(() => page.locator('.status').textContent()).toBe('Not saved: this project was deleted in another tab');
    expect(await page.getByRole('alert').textContent()).toMatch(/deleted in another tab/);
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await contentInput('text').fill('Kept');
    await page.waitForTimeout(1000);
    expect(await page.locator('.status').textContent()).toBe('Not saved: this project was deleted in another tab');
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('portfolio-builder-project:')).length)).toBe(1);

    // Keeping the work saves it as a project again.
    await page.getByRole('button', { name: 'Keep as new project' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    expect(await page.getByRole('alert').count()).toBe(0);
    expect(await page.title()).toBe('My site · Portfolio Builder');
    expect(await storedText(page)).toBe('Kept');
  });

  it('shows the deleted-project banner while a post is open, not only on the page canvas (M2)', async () => {
    await page.getByRole('button', { name: 'Add post' }).click();
    await page.locator('.right-panel [name="title"]').waitFor();
    const other = await openSecondTab();
    await deleteProject(other, 'My site');

    await expect.poll(() => page.locator('.status').textContent()).toBe('Not saved: this project was deleted in another tab');
    expect(await page.locator('.save-conflict').count()).toBe(1);
    await page.getByRole('button', { name: 'Keep as new project' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
  });

  it('shows what another tab saved when this tab has no unsaved edits (M2)', async () => {
    const other = await openSecondTab();
    await other.getByRole('button', { name: 'Avery Stone' }).click();
    await other.locator('.property-section input[name="text"]').fill('From the other tab');
    await expect.poll(() => other.locator('.status').textContent()).toMatch(/all changes saved/i);

    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('From the other tab');
    expect(await page.locator('.status').textContent()).toMatch(/all changes saved/i);
    expect(await page.getByRole('alert').count()).toBe(0);
    // The version it replaced is one Undo away.
    expect(await page.getByRole('button', { name: 'Undo', exact: true }).isDisabled()).toBe(false);
  });

  it('refuses to save over newer work from another tab until told which to keep (M2)', async () => {
    // Hold this tab's save timer so its edit is still unsaved when the other tab saves.
    await page.clock.install();
    await page.reload();
    const other = await openSecondTab();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    await page.clock.pauseAt(Date.now() + 60_000);
    await contentInput('text').fill('From this tab');
    expect(await page.locator('.status').textContent()).toMatch(/saving/i);

    // The clock is paused in both tabs, so the other tab's save is made the way its store makes one.
    await other.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project')!;
      const key = `portfolio-builder-project:${id}`;
      const doc = JSON.parse(localStorage.getItem(key)!);
      doc.nodes.name.properties.text = 'From the other tab';
      localStorage.setItem(key, JSON.stringify(doc));
      const index = JSON.parse(localStorage.getItem('portfolio-builder-projects')!);
      for (const meta of index.projects) if (meta.id === id) meta.revision += 1;
      localStorage.setItem('portfolio-builder-projects', JSON.stringify(index));
    });

    await expect.poll(() => page.locator('.status').textContent()).toBe('Not saved: another tab saved newer changes to this project');
    expect(await page.getByRole('alert').textContent()).toMatch(/Another tab saved newer changes/);
    // Letting the save timer run writes nothing over the other tab's work.
    await page.clock.runFor(1000);
    expect(await page.locator('.status').textContent()).toBe('Not saved: another tab saved newer changes to this project');
    expect(await storedText(page)).toBe('From the other tab');

    await page.getByRole('button', { name: 'Keep this tab’s version' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    expect(await storedText(page)).toBe('From this tab');
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('moves a document from the old single save slot into a project', async () => {
    await page.evaluate((json) => {
      localStorage.clear();
      localStorage.setItem('portfolio-builder-document', json);
    }, emptySiteJson());
    await page.reload();
    await page.getByText('No elements on this page.').waitFor();
    expect(await page.title()).toBe('My site · Portfolio Builder');
    expect(await page.evaluate(() => localStorage.getItem('portfolio-builder-document'))).toBeNull();
  });

  it('imports a document as a new project, leaving the open one alone', async () => {
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    await dialog.locator('textarea').fill(emptySiteJson());
    await dialog.getByRole('button', { name: 'Import as new project' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(await page.title()).toBe('Blank (imported) · Portfolio Builder');
    await page.getByRole('button', { name: /^Projects/ }).click();
    expect(await page.locator('.project-row').count()).toBe(2);
  });

  it('makes a component, reuses it, and edits every instance at once', async () => {
    await page.locator('.layer-item', { hasText: 'Project card' }).click();
    await page.getByRole('button', { name: 'Make component' }).click();
    const instances = canvas().locator('[data-component]');
    await expect.poll(() => instances.count()).toBe(1);
    expect(await page.locator('.component-item').textContent()).toContain('Project card');

    // Insert a second instance (after the first, which is selected).
    await page.getByRole('button', { name: 'Insert Project card' }).click();
    await expect.poll(() => instances.count()).toBe(2);
    // A click inside an instance selects the instance, not the component's content.
    await canvas().locator('[data-component] h3').first().click();
    expect(await page.locator('.selected-summary strong').textContent()).toBe('Component instance');

    // Edit the component: the change shows in both instances.
    await page.getByRole('button', { name: 'Edit component' }).click();
    await page.getByRole('status').filter({ hasText: 'Editing component' }).waitFor();
    await page.locator('.layer-item', { hasText: 'Brand System' }).click();
    await contentInput('text').fill('Identity');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect.poll(() => canvas().locator('[data-component] h3').allTextContents()).toEqual(['Identity', 'Identity']);

    // Detach one: it becomes ordinary elements that no longer follow the component.
    await canvas().locator('[data-component]').first().click();
    await page.getByRole('button', { name: 'Detach' }).click();
    await expect.poll(() => instances.count()).toBe(1);
    expect(await canvas().locator('h3').allTextContents()).toEqual(['Identity', 'Identity']);
  });

  it('leaves the component being edited when Import replaces the document', async () => {
    await page.locator('.layer-item', { hasText: 'Project card' }).click();
    await page.getByRole('button', { name: 'Make component' }).click();
    await page.getByRole('button', { name: 'Edit component' }).click();
    const banner = page.getByRole('status').filter({ hasText: 'Editing component' });
    await banner.waitFor();

    const doc = createEmptyDocument();
    doc.pages.blank = { id: 'blank', route: '/', title: 'Blank' };
    doc.nodes.welcome = { id: 'welcome', type: 'heading', parentId: 'blank', order: 0, properties: { text: 'Welcome', level: 1 } };
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    await dialog.locator('textarea').fill(JSON.stringify(doc));
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await dialog.getByRole('button', { name: 'Replace document' }).click();
    await expect.poll(() => dialog.count()).toBe(0);

    // The imported document has no such component, so the canvas shows its page again.
    await expect.poll(() => banner.count()).toBe(0);
    await expect.poll(() => canvas().locator('[data-node-id="welcome"]').textContent()).toBe('Welcome');
    expect(await page.locator('.layer-item').allTextContents()).toHaveLength(1);
  });

  it('adds a link block and puts new elements inside it', async () => {
    await page.getByRole('button', { name: '+ link block' }).click();
    await page.getByRole('button', { name: '+ text' }).click();
    const link = canvas().locator('a[data-interactive="link"]');
    await expect.poll(() => link.count()).toBe(1);
    expect(await link.locator('p').count()).toBe(1);
    expect(await link.getAttribute('href')).toBe('/');

    // Clicking the link on the canvas selects it instead of following it.
    await link.click({ position: { x: 2, y: 2 } });
    expect(page.url()).not.toContain('#');
    await page.locator('.layer-item', { hasText: 'Link block' }).click();
    await page.locator('select[name="kind"]').selectOption('disclosure');
    await expect.poll(() => canvas().locator('details[data-interactive="disclosure"] summary').textContent()).toBe('Details');
  });

  it('duplicates, reorders and deletes with buttons and keys', async () => {
    const headings = () => page.locator('.layer-item').allTextContents();
    await page.locator('.layer-item', { hasText: 'Avery Stone' }).click();
    await page.keyboard.press('Control+d');
    await expect.poll(async () => (await headings()).filter((name) => name.includes('Avery Stone')).length).toBe(2);
    await page.getByRole('button', { name: 'Move up' }).click();
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await headings()).filter((name) => name.includes('Avery Stone')).length).toBe(1);
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await headings()).filter((name) => name.includes('Avery Stone')).length).toBe(2);
    await page.keyboard.press('Escape');
    expect(await page.locator('.selected-summary').count()).toBe(0);
  });

  it('shows no navigation the published page does not have (M7)', async () => {
    // Only the site header's, shown inert as on the published page.
    expect(await canvas().locator('nav').count()).toBe(1);
    expect(await canvas().locator('[data-pb-chrome][inert] nav[aria-label="Site"]').count()).toBe(1);
    expect(await canvas().getByText('Contact').count()).toBe(0);
  });

  it('shows the page in a sandboxed frame, where markup cannot run scripts (L6)', async () => {
    expect(await page.locator('iframe[title="Page canvas"]').getAttribute('sandbox')).toBe('allow-same-origin');
    await expect.poll(() => canvas().locator('[data-node-id="name"]').count()).toBe(1);
    // None of the rendered page is in the editor's own document.
    expect(await page.locator('[data-node-id]').count()).toBe(0);

    // Markup a renderer bug let through stays inert in the frame; in the editor's page it would run.
    const ran = await page.evaluate(async () => {
      const handler = (flag: string) => `<img src="data:," onerror="window.top.${flag} = true">`;
      const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Page canvas"]')!.contentDocument!;
      frame.querySelector('.page-html')!.insertAdjacentHTML('beforeend', handler('ranInFrame'));
      const control = document.createElement('div');
      control.innerHTML = handler('ranInEditor');
      document.body.append(control);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const flags = window as unknown as { ranInFrame?: boolean; ranInEditor?: boolean };
      return { frame: flags.ranInFrame ?? false, editor: flags.ranInEditor ?? false };
    });
    expect(ran).toEqual({ frame: false, editor: true });
  });

  it('selects, drags and deletes on the canvas, with keys pressed in its frame (L6)', async () => {
    const name = canvas().locator('[data-node-id="name"]');
    await name.click();
    expect(await page.locator('.selected-summary small').textContent()).toBe('name');
    await page.getByRole('button', { name: 'Position freely' }).click();
    const x = page.locator('.layout-section input[type="number"]').first();
    await x.waitFor();
    const before = Number(await x.inputValue());
    const box = (await name.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 20, { steps: 5 });
    await page.mouse.move(box.x + 100, box.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => Number(await x.inputValue())).toBeGreaterThan(before + 30);

    // A press on the canvas puts focus in its frame; Delete there still removes the selected element.
    await canvas().locator('[data-node-id="eyebrow"]').click();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
    await page.keyboard.press('Delete');
    await expect.poll(() => canvas().locator('[data-node-id="eyebrow"]').count()).toBe(0);
    await page.keyboard.press('Control+z');
    await expect.poll(() => canvas().locator('[data-node-id="eyebrow"]').count()).toBe(1);
    // Escape there steps out of the selection.
    await canvas().locator('[data-node-id="eyebrow"]').click();
    expect(await page.locator('.selected-summary small').textContent()).toBe('eyebrow');
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('.selected-summary').count()).toBe(0);
  });

  it('refuses to insert a component that would make the page too big to render (M4)', async () => {
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import document' });
    await dialog.locator('textarea').fill(JSON.stringify(nestedComponents(4)));
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await dialog.getByRole('button', { name: 'Replace document' }).click();
    await expect.poll(() => dialog.count()).toBe(0);

    // The import's autosave can land after the refusal and say "All changes saved" over it.
    const shown = await recordStatus(page);
    await page.getByRole('button', { name: 'Insert Level 4' }).click();
    await expect.poll(shown)
      .toContain('Not inserted: the page "Home" would show more than 10,000 elements, the most a page can render.');
    expect(await page.locator('.layer-item').count()).toBe(0);
    expect(await canvas().locator('[data-component]').count()).toBe(0);

    // One level less fits.
    await page.getByRole('button', { name: 'Insert Level 3' }).click();
    await expect.poll(() => page.locator('.layer-item', { hasText: 'Level 3' }).count()).toBe(1);
    expect(await page.locator('.status').textContent()).not.toMatch(/Not inserted/);
  });
});

describe('editor: earlier versions and Recently deleted', () => {
  const projectsDialog = () => page.getByRole('dialog', { name: 'Projects' });
  const projectRows = () => projectsDialog().locator('.project-row');
  const focusedText = () => page.evaluate(() => document.activeElement?.closest('[data-project-id], summary')?.textContent ?? null);
  const revisionOf = (name: string) => page.evaluate((wanted) => {
    const index = JSON.parse(localStorage.getItem('portfolio-builder-projects')!) as { projects: { name: string; revision: number }[] };
    return index.projects.find((meta) => meta.name === wanted)?.revision;
  }, name);

  it('deletes with one press into Recently deleted, where Undo or Restore brings a project back as it was, even after a reload', async () => {
    await page.getByRole('button', { name: /^Projects/ }).click();
    await projectsDialog().getByRole('button', { name: 'New blank project' }).click();
    await page.getByRole('button', { name: '+ heading' }).click();
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const revision = await revisionOf('Untitled project');
    expect(revision).toBeGreaterThan(1);

    // Deleting the open project opens the other; focus goes to Recently deleted, where it went.
    await deleteProject(page, 'Untitled project');
    await expect.poll(() => projectRows().count()).toBe(1);
    await expect.poll(focusedText).toBe('Recently deleted');
    expect(await page.title()).toBe('My site · Portfolio Builder');

    // Undo puts it back, says so in the status region, and focuses its row.
    await page.getByRole('button', { name: 'Undo: Moved Untitled project to Recently deleted.' }).click();
    await expect.poll(() => projectRows().count()).toBe(2);
    await page.getByRole('status').getByText('Restored Untitled project.').waitFor();
    await expect.poll(focusedText).toMatch(/^Untitled project/);

    // Deleted again, it is still there after a reload, with when it goes for good; Restore keeps its name and revision.
    await projectRows().filter({ hasText: 'Untitled project' }).getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => projectRows().count()).toBe(1);
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    await page.getByRole('button', { name: /^Projects/ }).click();
    await projectsDialog().locator('summary', { hasText: 'Recently deleted' }).click();
    const entry = projectsDialog().locator('.deleted-row', { hasText: 'Untitled project' });
    await expect.poll(() => entry.locator('small').textContent()).toMatch(/^Deleted just now · removed for good on \S/);
    await entry.getByRole('button', { name: 'Restore Untitled project' }).click();
    await expect.poll(() => projectRows().count()).toBe(2);
    expect(await revisionOf('Untitled project')).toBe(revision);
    await expect.poll(focusedText).toMatch(/^Untitled project/);
    await expect.poll(() => projectsDialog().locator('.deleted-row').count()).toBe(0);
  });

  it('keeps earlier versions of a local project; restoring one is an edit Undo takes back, and they last across a reload', async () => {
    await page.addInitScript(() => { (globalThis as { __pbVersionIntervalMs?: number }).__pbVersionIntervalMs = 0; });
    await page.reload();
    await page.getByRole('button', { name: 'Avery Stone' }).click();
    for (const text of ['First', 'Second']) {
      await contentInput('text').fill(text);
      await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    }
    const history = page.getByRole('dialog', { name: 'Earlier versions of My site' });
    const restoreButtons = history.getByRole('button', { name: /^Restore the version from / });
    /** Opens the dialog once it lists `count` versions: each is kept a moment after its save. */
    async function openHistory(count: number) {
      await expect.poll(async () => {
        await page.getByRole('button', { name: 'History', exact: true }).click();
        await history.locator('.account-row, .account-note').first().waitFor();
        const shown = await restoreButtons.count();
        if (shown < count) await page.keyboard.press('Escape');
        return shown;
      }).toBeGreaterThanOrEqual(count);
    }
    await openHistory(2);

    // The older one, restored: the dialog closes, saying so, and focus goes back to History.
    await restoreButtons.nth(1).click();
    await expect.poll(() => history.count()).toBe(0);
    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('First');
    await page.getByRole('status').getByText(/^Restored the version from /).waitFor();
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('History');
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => canvas().locator('[data-node-id="name"]').textContent()).toBe('Second');

    // Kept across a reload, and one opens as a separate project.
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    await page.reload();
    await page.getByRole('button', { name: 'Second' }).waitFor();
    await openHistory(2);
    await history.getByRole('button', { name: /^Open as a copy: / }).last().click();
    await expect.poll(() => page.title()).toMatch(/^My site \(.+\) · Portfolio Builder$/);
  });

  it('asks twice before deleting for good, and keeps no versions, where the browser gives no IndexedDB', async () => {
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
    await page.reload();
    await page.getByRole('button', { name: 'History', exact: true }).click();
    const history = page.getByRole('dialog', { name: 'Earlier versions of My site' });
    await history.getByText('Earlier versions are not kept in this browser', { exact: false }).waitFor();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: /^Projects/ }).click();
    await projectsDialog().getByRole('button', { name: 'New blank project' }).click();
    await page.getByRole('button', { name: /^Projects/ }).click();
    const row = projectRows().filter({ hasText: 'My site' });
    await row.getByRole('button', { name: 'Delete' }).click();
    await row.getByRole('button', { name: 'Delete project' }).waitFor();
    expect(await projectRows().count()).toBe(2);
    expect(await projectsDialog().getByText('Recently deleted').count()).toBe(0);
    await row.getByRole('button', { name: 'Delete project' }).click();
    await expect.poll(() => projectRows().count()).toBe(1);
  });
});

describe('editor: the site header, footer and navigation', () => {
  /** Opens a document with three pages, no site settings and a heading on the home page. */
  async function openThreePages() {
    const doc = createEmptyDocument();
    doc.pages = {
      home: { id: 'home', route: '/', title: 'Home' },
      contact: { id: 'contact', route: '/contact', title: 'Contact' },
      about: { id: 'about', route: '/about', title: 'About' },
    };
    doc.nodes = { hello: { id: 'hello', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hello', level: 1 } } };
    await importAsNewProject(doc);
    await canvas().locator('[data-node-id="hello"]').waitFor();
  }
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? null);
  const rows = () => page.getByRole('list', { name: 'Navigation links' }).getByRole('listitem');
  const header = () => canvas().locator('header[data-pb-chrome][inert]');

  it('sets up the header and its links from the keyboard, shown inert on the canvas', async () => {
    await openThreePages();
    const tab = page.getByRole('tab', { name: 'Site' });
    await tab.focus();
    await page.keyboard.press('Enter');
    expect(await tab.getAttribute('aria-selected')).toBe('true');

    const name = page.getByRole('textbox', { name: 'Site name' });
    await name.focus();
    await page.keyboard.type('Studio');
    // From None to the built-in header: arrow keys move through a radio group, choosing as they go.
    await page.getByRole('radio', { name: 'None' }).first().focus();
    await page.keyboard.press('ArrowDown');
    expect(await page.getByRole('radio', { name: 'Name and navigation' }).isChecked()).toBe(true);

    // "Add link" adds the first page no link goes to, and focuses its label.
    const add = page.getByRole('button', { name: 'Add link' });
    await add.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows().count()).toBe(1);
    expect(await rows().first().getByRole('textbox', { name: 'Label' }).inputValue()).toBe('Home');
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).value)).toBe('Home');

    // The second goes to Contact; point it at About with its select, and name it.
    await add.focus();
    await page.keyboard.press('Enter');
    const second = rows().nth(1);
    await second.getByRole('combobox', { name: 'Links to' }).selectOption({ label: 'About' });
    await second.getByRole('textbox', { name: 'Label' }).focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('About');
    await expect.poll(() => header().locator('nav a').allTextContents()).toEqual(['Home', 'About']);

    // Move up keeps focus on the moved link's Move up button, now disabled at the top.
    await page.getByRole('button', { name: 'Move up “About”' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => header().locator('nav a').allTextContents()).toEqual(['About', 'Home']);
    expect(await focused()).toBe('Move up “About”');
    expect(await page.getByRole('button', { name: 'Move up “About”' }).getAttribute('aria-disabled')).toBe('true');
    expect(await header().locator('.pb-site-name').textContent()).toBe('Studio');

    // The header is for looking at: a click on it selects nothing.
    const box = (await header().boundingBox())!;
    await page.mouse.click(box.x + 4, box.y + box.height / 2);
    expect(await page.locator('.selected-summary').count()).toBe(0);
    expect(await canvas().locator('a.pb-skip').count()).toBe(0);

    // One Undo puts the order back.
    await page.getByRole('button', { name: 'Move up “About”' }).focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => header().locator('nav a').allTextContents()).toEqual(['Home', 'About']);
    expect(await rows().first().getByRole('textbox', { name: 'Label' }).inputValue()).toBe('Home');
  });

  it('keeps a custom header out of the way: no selection, focus, navigation or outline from it', async () => {
    const doc = createEmptyDocument();
    doc.pages = { home: { id: 'home', route: '/', title: 'Home' }, about: { id: 'about', route: '/about', title: 'About' } };
    doc.nodes = {
      title: { id: 'title', type: 'heading', parentId: 'home', order: 0, properties: { text: 'Hello', level: 1 } },
      inst: { id: 'inst', type: 'component', parentId: 'home', order: 1, properties: { component: 'brand' } },
      brand: { id: 'brand', type: 'container', parentId: null, properties: { label: 'Brand' } },
      brandName: { id: 'brandName', type: 'heading', parentId: 'brand', order: 0, properties: { text: 'Brand', level: 2 } },
      brandNav: { id: 'brandNav', type: 'nav', parentId: 'brand', order: 1, properties: {} },
    };
    doc.site = { nav: [{ label: 'Home', page: 'home' }, { label: 'About', page: 'about' }], header: { component: 'brand' }, footer: { text: 'f' } };
    await importAsNewProject(doc);
    const chromeHeader = canvas().locator('header[data-pb-chrome]');
    await chromeHeader.locator('[data-node-id="brandName"]').waitFor();
    const selected = () => page.locator('.selected-summary small').allTextContents();

    // (b) Both regions are inert.
    expect(await chromeHeader.evaluate((el) => (el as HTMLElement).inert)).toBe(true);
    expect(await canvas().locator('footer[data-pb-chrome]').evaluate((el) => (el as HTMLElement).inert)).toBe(true);

    // (a) With the page's heading selected, a click on the header's heading does not select it (or anything in the
    // header): the click reaches no element of the page, so the selection clears.
    await canvas().locator('main [data-node-id="title"]').click();
    expect(await selected()).toEqual(['title']);
    const heading = (await chromeHeader.locator('[data-node-id="brandName"]').boundingBox())!;
    await page.mouse.click(heading.x + heading.width / 2, heading.y + heading.height / 2);
    await expect.poll(selected).toEqual([]);

    // (c) A header link cannot take focus.
    const link = chromeHeader.locator('a', { hasText: 'About' });
    await link.focus();
    expect(await canvas().locator('body').evaluate(() => document.activeElement?.closest('header') ?? null)).toBeNull();

    // (d) A click on it does not navigate the canvas.
    const frame = (await (await page.locator('iframe[title="Page canvas"]').elementHandle())!.contentFrame())!;
    const before = await frame.evaluate(() => location.href);
    const box = (await link.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    expect(await frame.evaluate(() => location.href)).toBe(before);
    expect(await canvas().locator('main [data-node-id="title"]').count()).toBe(1);

    // (e) The instance of the same component on the page, selected, is outlined there and not in the header.
    await canvas().locator('main [data-node-id="inst"]').click();
    expect(await selected()).toEqual(['inst']);
    // Off the canvas, so the instance's hover outline does not stand in for the selection's.
    await page.mouse.move(0, 0);
    const outline = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).outlineStyle);
    await expect.poll(() => outline(canvas().locator('main [data-node-id="inst"]'))).toBe('solid');
    for (const element of await chromeHeader.locator('[data-node-id]').all()) expect(await outline(element)).toBe('none');
  });

  it('removes a link from the keyboard, moving focus to the next one, or to Add link', async () => {
    await page.getByRole('tab', { name: 'Site' }).click();
    // The sample links Home; add a link to an address after it.
    await page.getByRole('button', { name: 'Add link' }).click();
    await expect.poll(() => rows().count()).toBe(2);
    expect(await rows().nth(1).getByRole('combobox', { name: 'Links to' }).inputValue()).toBe('url');
    await page.getByRole('button', { name: 'Remove “Home”' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows().count()).toBe(1);
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).value)).toBe('Link');
    await page.getByRole('button', { name: 'Remove “Link”' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows().count()).toBe(0);
    expect(await focused()).toBe('Add link');

    // As with every removal, a notice offers to undo it, which brings the link back.
    const undo = page.getByRole('button', { name: 'Undo: Link “Link” removed' });
    await undo.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows().count()).toBe(1);
    expect(await rows().first().getByRole('textbox', { name: 'Label' }).inputValue()).toBe('Link');
  });

  it('leaves the header and footer off a bare page, and off a component being edited', async () => {
    await expect.poll(() => canvas().locator('[data-pb-chrome]').count()).toBe(2);
    const show = page.getByRole('checkbox', { name: 'Show the site header and footer on this page' });
    await show.uncheck();
    await expect.poll(() => canvas().locator('[data-pb-chrome]').count()).toBe(0);
    await show.check();
    await expect.poll(() => canvas().locator('[data-pb-chrome]').count()).toBe(2);
    await page.locator('.layer-item', { hasText: 'Project card' }).click();
    await page.getByRole('button', { name: 'Make component' }).click();
    await page.getByRole('button', { name: 'Edit component' }).click();
    await expect.poll(() => canvas().locator('[data-pb-chrome]').count()).toBe(0);
    expect(await canvas().locator('main').count()).toBe(1);
  });

  it('adds a navigation element whose links are edited in the Site tab', async () => {
    await page.getByRole('button', { name: '+ navigation' }).click();
    await expect.poll(() => canvas().locator('main nav.pb-nav a').allTextContents()).toEqual(['Home']);
    expect(await page.locator('.right-panel').getByText("Shows the site's navigation links.").count()).toBe(1);
    // Named "Main" until it is given a name of its own, apart from the header's "Site".
    await expect.poll(() => canvas().locator('main nav.pb-nav').getAttribute('aria-label')).toBe('Main');
    await contentInput('label').fill('Sections');
    await expect.poll(() => canvas().locator('main nav.pb-nav').getAttribute('aria-label')).toBe('Sections');
    await page.getByRole('button', { name: 'Edit links' }).click();
    expect(await page.getByRole('tab', { name: 'Site' }).getAttribute('aria-selected')).toBe('true');
  });
});

// The published animations' tests are in published-animations.browser.test.ts, which runs on every engine.

describe('editor: posts', () => {
  const field = (name: string) => page.locator(`.right-panel [name="${name}"]`);
  const preview = () => page.frameLocator('.content-preview iframe');

  async function newPost() {
    await page.getByRole('button', { name: 'Add post' }).click();
    await field('title').waitFor();
  }

  it('creates a post, writes it with a live preview, and publishes it with a listing page', async () => {
    await newPost();
    await field('title').fill('Hello, world');
    expect(await field('route').inputValue()).toBe('/blog/hello-world');

    const body = page.locator('#content-body');
    await body.fill('Some **bold** text and a [link](/about).\n\n- one\n- two');
    await expect.poll(() => preview().locator('.pb-body strong').textContent()).toBe('bold');
    expect(await preview().locator('h1').textContent()).toBe('Hello, world');
    expect(await preview().locator('.pb-draft').count()).toBe(1);
    // The sidebar lists it as a draft.
    expect(await page.locator('.content-list .page-item.draft').count()).toBe(1);

    // A draft is not published...
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    let files = await publishedFiles();
    expect(files).toContain('blog/index.html');
    expect(files).not.toContain('blog/hello-world/index.html');
    await page.getByRole('button', { name: 'Close' }).first().click();

    // ...until it is marked published.
    await field('published').check();
    await expect.poll(() => preview().locator('time').count()).toBe(1);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    files = await publishedFiles();
    expect(files).toEqual(expect.arrayContaining(['blog/index.html', 'blog/hello-world/index.html', 'index.html']));
  });

  it('previews the listing page and lets its route be changed', async () => {
    await newPost();
    await field('published').check();
    await page.locator('.listing-item').first().click();
    await expect.poll(() => preview().locator('.pb-listing h1').textContent()).toBe('Blog');
    expect(await preview().locator('.pb-item').count()).toBe(1);
    await field('listing-route').fill('writing');
    await expect.poll(() => field('listing-route').getAttribute('aria-invalid')).toBe('true');
    await field('listing-route').fill('/writing');
    await expect.poll(() => preview().locator('.pb-listing h1').count()).toBe(1);
    expect(await page.locator('.listing-item').first().textContent()).toContain('/writing');
  });

  it('rejects a cover image that is not a full address and says why', async () => {
    await newPost();
    await field('cover-url').fill('/images/cat.png');
    await expect.poll(() => page.getByRole('alert').textContent()).toMatch(/full address starting with https/);
    await field('cover-url').fill('https://images.example/cat.png');
    await field('cover-alt').fill('A cat');
    await expect.poll(() => preview().locator('img.pb-cover').getAttribute('alt')).toBe('A cat');
  });

  it('keeps tags as typed until the field is left, then saves them', async () => {
    await newPost();
    const tags = field('tags');
    await tags.click();
    await page.keyboard.type('design, process,');
    expect(await tags.inputValue()).toBe('design, process,');
    await tags.blur();
    await expect.poll(() => tags.inputValue()).toBe('design, process');
    await expect.poll(() => page.locator('.status').textContent()).toMatch(/all changes saved/i);
    const stored = JSON.parse((await page.evaluate(() => {
      const id = localStorage.getItem('portfolio-builder-last-project');
      return localStorage.getItem(`portfolio-builder-project:${id}`);
    }))!);
    expect(stored.schemaVersion).toBe(SCHEMA_VERSION);
    expect(stored.content.posts[0].tags).toEqual(['design', 'process']);
  });

  it('publishes tag pages, and a feed once the site address is set', async () => {
    await newPost();
    await field('title').fill('Tagged');
    await field('published').check();
    await field('tags').fill('Rust, Web Dev');
    await field('tags').blur();
    await expect.poll(() => preview().locator('a.pb-tag').count()).toBe(2);
    expect(await preview().locator('a.pb-tag').first().getAttribute('href')).toBe('/blog/tags/rust');

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    let files = await publishedFiles();
    expect(files).toEqual(expect.arrayContaining(['blog/tags/index.html', 'blog/tags/rust/index.html', 'blog/tags/web-dev/index.html']));
    expect(files).not.toContain('feed.xml');

    const address = page.locator('.modal [name="site-url"]');
    await address.fill('https://me.example');
    await address.press('Enter');
    await expect.poll(async () => page.getByTestId('publish-files').locator('li').allTextContents()).toEqual(
      expect.arrayContaining(['feed.xml', 'sitemap.xml']),
    );
    // The address is remembered for this project.
    await page.getByRole('button', { name: 'Close' }).first().click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    expect(await address.inputValue()).toBe('https://me.example');
    files = await publishedFiles();
    expect(files).toContain('feed.xml');
  });

  it('deletes a post, and Undo brings it back', async () => {
    await newPost();
    await field('title').fill('Short-lived');
    await page.getByRole('button', { name: 'Delete post' }).click();
    await expect.poll(() => page.locator('.content-list').first().getByText('Short-lived', { exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => page.locator('.content-list').first().getByText('Short-lived', { exact: true }).count()).toBe(1);
  });

  it('previews in a sandboxed frame too, where links do not navigate (L6)', async () => {
    await newPost();
    expect(await page.locator('.content-preview iframe').getAttribute('sandbox')).toBe('allow-same-origin');
    await page.locator('#content-body').fill('Read [about me](/about).');
    await expect.poll(() => preview().locator('.pb-body a').count()).toBe(1);
    expect(await page.locator('.pb-body').count()).toBe(0);
    await preview().locator('.pb-body a').click();
    await page.waitForTimeout(300);
    expect(await preview().locator('.pb-body a').textContent()).toBe('about me');
  });

  it('goes back to the page canvas when a page is picked', async () => {
    await newPost();
    await page.getByRole('button', { name: /^Home/ }).click();
    await page.getByRole('button', { name: 'Avery Stone' }).waitFor();
    expect(await page.locator('#content-body').count()).toBe(0);
    expect(await canvas().locator('[data-node-id="name"]').isVisible()).toBe(true);
  });

  it('uploads an image to the asset server, shows it responsively, and bundles it into the download', async () => {
    const { bytes, variants, uploads } = await stubAssetServer();
    await page.getByRole('button', { name: '+ image' }).click();
    await page.locator('input[name="image-file"]').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpeg') });
    await expect.poll(() => page.getByTestId('image-asset').textContent()).toBe('photo.jpg · 640×320 · 3 files');
    expect(uploads()).toBe(1);
    const picture = canvas().locator('picture');
    expect(await picture.locator('source[type="image/avif"]').getAttribute('srcset')).toBe(`${variants[0]!.url} 320w`);
    expect(await picture.locator('img').getAttribute('srcset')).toBe(`${variants[1]!.url} 320w, ${variants[2]!.url} 640w`);
    // The id is not a text field to edit.
    expect(await contentInput('assetId').count()).toBe(0);

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    expect(await page.locator('.modal [name="bundle-images"]').isChecked()).toBe(true);
    expect(await publishedFiles()).toContain('assets/ (3 files from the asset server)');
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download site.zip' }).click();
    const zip = await (await downloaded).createReadStream().then(async (stream) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    });
    for (const [name, content] of bytes) {
      expect(zip.includes(`site/assets/${name}`)).toBe(true);
      // Stored uncompressed, so the bytes appear as they are.
      expect(zip.includes(content)).toBe(true);
    }

    // When an image cannot be fetched, nothing is downloaded and the dialog says why.
    bytes.delete([...bytes.keys()][0]!);
    await page.getByRole('button', { name: 'Download site.zip' }).click();
    await expect.poll(() => page.getByTestId('download-error').textContent()).toContain('1 image file(s) could not be fetched');

    // Without bundling, pages link to the asset server and the dialog warns that it is local.
    await page.locator('.modal [name="bundle-images"]').uncheck();
    await expect.poll(() => page.getByTestId('publish-warnings').textContent()).toContain('is served from this computer');
  });

  it('inserts an uploaded image at the caret from the keyboard, and one Undo takes back the text and the image', async () => {
    const { ref } = await stubAssetServer();
    await newPost();
    const body = page.locator('#content-body');
    await body.fill('Before after');
    await body.focus();
    await body.evaluate((textarea: HTMLTextAreaElement) => textarea.setSelectionRange(7, 7));
    // Shift+Tab from the text reaches "Insert image…", above it.
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Insert image…');
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Insert image' });
    await picker.getByRole('group', { name: 'Images in this site' }).waitFor();
    // No images yet, so focus starts on the upload.
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name)).toBe('image-file');
    // A slow upload, during which focus stays where it was.
    let answer = () => {};
    await page.route('**/v1/assets', async (route) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      await route.fallback();
    });
    await picker.locator('input[name="image-file"]').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpeg') });
    await picker.getByText('Optimizing…').waitFor();
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name)).toBe('image-file');
    answer();
    await expect.poll(() => picker.getByRole('radio', { name: /photo\.jpg/ }).isChecked()).toBe(true);
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name)).toBe('image-file');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name)).toBe('image-alt');
    await page.keyboard.type('A [small] photo');
    await page.keyboard.press('Enter');
    await expect.poll(() => picker.count()).toBe(0);

    const inserted = `![A \\[small\\] photo](asset:${ref.id})`;
    expect(await body.inputValue()).toBe(`Before ${inserted}after`);
    // Focus is back in the text, just after the image.
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('content-body');
    expect(await body.evaluate((textarea: HTMLTextAreaElement) => textarea.selectionStart)).toBe(7 + inserted.length);
    await expect.poll(() => preview().locator('.pb-body picture img').getAttribute('alt')).toBe('A [small] photo');
    expect(await page.getByTestId('body-alt-notes').count()).toBe(0);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => body.inputValue()).toBe('Before after');
    await expect.poll(() => preview().locator('.pb-body picture').count()).toBe(0);
    // The image went with the text: the picker has none to offer.
    await page.getByRole('button', { name: 'Insert image…' }).click();
    await picker.getByText('No images yet: upload one.').waitFor();
  });

  it('says when the image server cannot be reached, and still inserts an image already in the site', async () => {
    await page.route('http://127.0.0.1:8787/**', (route) => route.abort('connectionrefused'));
    await importWithImages('fern');
    await newPost();
    await page.getByRole('button', { name: 'Insert image…' }).click();
    const picker = page.getByRole('dialog', { name: 'Insert image' });
    // The image in the site is offered (named, though its thumbnail cannot load) and has focus.
    await picker.getByRole('group', { name: 'Images in this site' }).waitFor();
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value)).toBe('fern');
    await picker.locator('input[name="image-file"]').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpeg') });
    await expect.poll(() => picker.getByRole('alert').textContent()).toBe(
      'The image server at http://127.0.0.1:8787 could not be reached. Start pb-assets, sign in to use your account’s, or pick an image already in this site.',
    );
    await picker.getByRole('radio', { name: /fern\.png/ }).check();
    await picker.getByRole('textbox', { name: 'Alt text' }).fill('A fern');
    await picker.getByRole('button', { name: 'Insert' }).click();
    await expect.poll(() => page.locator('#content-body').inputValue()).toBe('![A fern](asset:fern)');
    // An image without variants is a plain <img>.
    await expect.poll(() => preview().locator('.pb-body img').getAttribute('alt')).toBe('A fern');
  });

  it('uses the uploaded copy of an image the site has already, with the URLs of the server it went to', async () => {
    const { ref, variants } = await stubAssetServer();
    // The same image (so the same id), uploaded before to a server whose URLs no longer work.
    await importWithImages(ref.id);
    await newPost();
    await page.getByRole('button', { name: 'Insert image…' }).click();
    const picker = page.getByRole('dialog', { name: 'Insert image' });
    await picker.locator('input[name="image-file"]').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpeg') });
    // One choice, the upload, chosen.
    await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.image-choice')].map((choice) => `${choice.querySelector('input')!.checked} ${choice.textContent}`)))
      .toEqual(['true photo.jpg · 640×320 · 3 files']);
    await picker.getByRole('textbox', { name: 'Alt text' }).fill('A photo');
    await picker.getByRole('button', { name: 'Insert' }).click();
    await expect.poll(() => page.locator('#content-body').inputValue()).toBe(`![A photo](asset:${ref.id})`);
    await expect.poll(() => preview().locator('.pb-body picture img').getAttribute('src')).toBe(variants[2]!.url);
  });

  it('leaves the document alone on Ctrl+Z while the image picker is open', async () => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await importWithImages('fern');
    await newPost();
    const body = page.locator('#content-body');
    await body.fill('Kept');
    await page.getByRole('button', { name: 'Insert image…' }).click();
    const picker = page.getByRole('dialog', { name: 'Insert image' });
    await picker.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(200);
    expect(await body.inputValue()).toBe('Kept');
    // In a text field of the picker, the browser's own undo still applies.
    const alt = picker.getByRole('textbox', { name: 'Alt text' });
    await alt.focus();
    await page.keyboard.type('Fern');
    await page.keyboard.press('Control+z');
    await expect.poll(() => alt.inputValue()).toBe('');
    expect(await body.inputValue()).toBe('Kept');
    expect(errors).toEqual([]);
  });

  it('inserts at the caret, not at the old selection, when the text changed while the picker loaded', async () => {
    await importWithImages('fern');
    await newPost();
    const body = page.locator('#content-body');
    await body.fill('old');
    await body.evaluate((textarea: HTMLTextAreaElement) => textarea.setSelectionRange(0, 3));
    // The picker's code is slow to arrive, and meanwhile the text is edited.
    let arrive = () => {};
    await page.route('**/src/ImagePicker.tsx*', async (route) => {
      await new Promise<void>((resolve) => { arrive = resolve; });
      await route.fallback();
    });
    await page.getByRole('button', { name: 'Insert image…' }).click();
    await page.getByText('Loading the image picker…').waitFor();
    await body.focus();
    await body.evaluate((textarea: HTMLTextAreaElement) => textarea.setSelectionRange(0, 0));
    await page.keyboard.type('NEW ');
    await expect.poll(() => body.inputValue()).toBe('NEW old');
    arrive();
    const picker = page.getByRole('dialog', { name: 'Insert image' });
    await picker.getByRole('radio', { name: /fern\.png/ }).check();
    await picker.getByRole('textbox', { name: 'Alt text' }).fill('A fern');
    await picker.getByRole('button', { name: 'Insert' }).click();
    // Neither "NEW " nor "old" is replaced: the image goes where the caret was left.
    await expect.poll(() => body.inputValue()).toBe('NEW ![A fern](asset:fern)old');
  });

  it('reopens the cover picker on the cover, with its alt text or Decorative', async () => {
    await importWithImages('fern', 'moss');
    await newPost();
    const picker = page.getByRole('dialog', { name: 'Cover image' });
    const reopen = async () => {
      await page.getByRole('button', { name: 'Choose image…' }).click();
      await picker.getByRole('group', { name: 'Images in this site' }).waitFor();
    };
    await reopen();
    await picker.getByRole('radio', { name: /moss\.png/ }).check();
    await picker.getByRole('textbox', { name: 'Alt text' }).fill('Moss on a stone');
    await picker.getByRole('button', { name: 'Use image' }).click();
    await expect.poll(() => field('cover-alt').inputValue()).toBe('Moss on a stone');

    await reopen();
    expect(await picker.getByRole('radio', { name: /moss\.png/ }).isChecked()).toBe(true);
    expect(await picker.getByRole('textbox', { name: 'Alt text' }).inputValue()).toBe('Moss on a stone');
    expect(await picker.getByRole('checkbox', { name: /Decorative/ }).isChecked()).toBe(false);
    await picker.getByRole('button', { name: 'Cancel' }).click();

    await field('cover-decorative').check();
    await reopen();
    expect(await picker.getByRole('checkbox', { name: /Decorative/ }).isChecked()).toBe(true);
    expect(await picker.getByRole('textbox', { name: 'Alt text' }).isDisabled()).toBe(true);
  });

  it('deploys a preview to the host, then makes it live', async () => {
    const { createServer: createHttpServer, request } = await import('node:http');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { HostStore, createHost } = await import('@portfolio-blog/host');
    const root = await mkdtemp(join(tmpdir(), 'pb-editor-deploy-'));
    const hostServer = createHttpServer();
    await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
    const port = (hostServer.address() as { port: number }).port;
    const token = 'browser-test-token';
    // A real pb-host that allows only the editor's origin, so this checks the CORS preflight too.
    const host = createHost({ store: await HostStore.open(root), sitesUrl: `http://localhost:${port}`, allowedOrigins: [new URL(url).origin], token });
    hostServer.on('request', host.handle);
    const visit = (hostName: string) => new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: hostName } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end();
    });
    const setField = async (name: string, value: string) => {
      await page.locator(`.modal [name="${name}"]`).fill(value);
      await page.locator(`.modal [name="${name}"]`).dispatchEvent('change');
    };
    try {
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await page.locator('.modal details.hosting summary').click();
      await setField('site-name', 'avery');
      await setField('host-url', `http://127.0.0.1:${port}`);

      // Without the token, the host says what is missing.
      await page.getByRole('button', { name: 'Deploy preview' }).click();
      await expect.poll(() => page.getByTestId('deploy-error').textContent()).toContain('needs its deploy token');

      await setField('host-token', token);
      await page.getByRole('button', { name: 'Deploy preview' }).click();
      await expect.poll(() => page.getByTestId('deploy-result').textContent()).toContain('Preview ready');
      const previewUrl = await page.getByTestId('deploy-result').locator('a').first().getAttribute('href');
      expect(previewUrl).toMatch(new RegExp(`^http://[a-z2-7]{12}--avery\\.localhost:${port}$`));
      expect(await visit(new URL(previewUrl!).host)).toContain('Avery Stone');
      expect(await visit('avery.localhost')).toContain('Nothing has been published');

      await page.getByRole('button', { name: 'Make it live' }).click();
      await expect.poll(() => page.getByTestId('deploy-result').textContent()).toContain(`Live at http://avery.localhost:${port}`);
      expect(await visit('avery.localhost')).toContain('Avery Stone');
    } finally {
      hostServer.closeAllConnections();
      await new Promise((resolve) => hostServer.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function importAsNewProject(doc: object) {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.locator('.modal textarea').fill(JSON.stringify(doc));
  await page.getByRole('button', { name: 'Import as new project' }).click();
}

/** Opens a new project with one page and, already in the site, an image without variants for each of `names`. */
async function importWithImages(...names: string[]) {
  const doc = createEmptyDocument();
  doc.pages.home = { id: 'home', route: '/', title: 'Home' };
  for (const name of names) {
    doc.assets[name] = { id: name, type: 'image', url: `http://127.0.0.1:8787/files/${name}.png`, mimeType: 'image/png', width: 800, height: 600, metadata: { originalName: `${name}.png` } };
  }
  await importAsNewProject(doc);
}

/**
 * Stands in for `pb-assets serve` on its default address: an upload of photo.jpg gives a 640×320 image with three
 * variants, whose files it serves.
 */
async function stubAssetServer() {
  const { createHash } = await import('node:crypto');
  const server = 'http://127.0.0.1:8787';
  const bytes = new Map<string, Buffer>();
  const variants = [];
  for (const [width, ext, type] of [[320, 'avif', 'image/avif'], [320, 'jpg', 'image/jpeg'], [640, 'jpg', 'image/jpeg']] as const) {
    const content = Buffer.from(`pixels ${width} ${ext}`);
    const file = `photo-${width}w.${createHash('sha256').update(content).digest('hex').slice(0, 12)}.${ext}`;
    bytes.set(file, content);
    variants.push({ url: `${server}/files/${file}`, file, mimeType: type, width, height: width / 2, bytes: content.length });
  }
  const ref = {
    id: 'img-00112233aabbccdd', type: 'image', url: variants[2]!.url, hash: 'sha256:00', mimeType: 'image/jpeg',
    width: 640, height: 320, variants, metadata: { originalName: 'photo.jpg' },
  };
  let uploads = 0;
  await page.route(`${server}/**`, async (route) => {
    const request = route.request();
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (request.method() === 'POST' && request.url().endsWith('/v1/assets')) {
      uploads += 1;
      expect(request.postDataBuffer()?.includes('filename="photo.jpg"')).toBe(true);
      expect(request.headers()['x-pb-upload']).toBe('1');
      await route.fulfill({ status: 201, headers, contentType: 'application/json', body: JSON.stringify(ref) });
      return;
    }
    const name = request.url().split('/files/')[1] ?? '';
    const content = bytes.get(name);
    if (content) await route.fulfill({ status: 200, headers, contentType: 'application/octet-stream', body: content });
    else await route.fulfill({ status: 404, headers, body: 'not found' });
  });
  return { bytes, variants, ref, uploads: () => uploads };
}

/** Another tab on the same storage as `page`, open on the same project. */
async function openSecondTab(): Promise<Page> {
  const other = await page.context().newPage();
  await other.goto(url);
  await other.getByRole('button', { name: 'Avery Stone' }).waitFor();
  return other;
}

/**
 * Deletes the project named `name` in `tab`, with the Projects dialog's Delete, once the dialog shows Recently deleted:
 * until the device's IndexedDB has opened, deleting asks twice.
 */
async function deleteProject(tab: Page, name: string): Promise<void> {
  await tab.getByRole('button', { name: /^Projects/ }).click();
  const dialog = tab.getByRole('dialog', { name: 'Projects' });
  await dialog.locator('summary', { hasText: 'Recently deleted' }).waitFor();
  await dialog.locator('.project-row', { hasText: name }).getByRole('button', { name: 'Delete' }).click();
}

/** The saved text of the sample's name heading in the last project opened in `tab`'s storage. */
function storedText(tab: Page): Promise<string | undefined> {
  return tab.evaluate(() => {
    const id = localStorage.getItem('portfolio-builder-last-project');
    const stored = localStorage.getItem(`portfolio-builder-project:${id}`);
    return stored ? JSON.parse(stored).nodes.name?.properties?.text : undefined;
  });
}

/** A valid document with one empty page. */
function emptySiteJson(): string {
  const doc = createEmptyDocument();
  doc.pages.blank = { id: 'blank', route: '/', title: 'Blank' };
  return JSON.stringify(doc);
}
