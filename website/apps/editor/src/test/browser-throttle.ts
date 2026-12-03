import type { Page } from 'playwright';

/**
 * Slows `page`'s main thread BROWSER_CPU_THROTTLE times (e.g. 8) through the DevTools protocol, to run the browser
 * tests about as slowly as a CI runner does: `BROWSER_CPU_THROTTLE=8 pnpm run test`. Unset, or 1, it does nothing.
 */
export async function throttle(page: Page): Promise<void> {
  const rate = Number(process.env.BROWSER_CPU_THROTTLE ?? 1);
  if (!(rate > 1)) return;
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate });
}
