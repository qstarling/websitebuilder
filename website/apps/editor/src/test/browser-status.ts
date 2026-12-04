import type { Page } from 'playwright';

/**
 * Records each text `page`'s status line shows from now on, and returns a reader of them all, one per line. A message
 * there gives way to "All changes saved" once an autosave lands, which on a slow machine can be before a poll reads
 * it, so a test looks for the message among everything shown rather than at what is shown now.
 */
export async function recordStatus(page: Page): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const shown: string[] = [];
    (window as unknown as { statusShown: string[] }).statusShown = shown;
    const status = document.querySelector('.status')!;
    new MutationObserver(() => shown.push(status.textContent ?? '')).observe(status, { childList: true, characterData: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { statusShown: string[] }).statusShown.join('\n'));
}
