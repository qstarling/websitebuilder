import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AxeResults } from 'axe-core';
import type { Page } from 'playwright';

const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/**
 * The WCAG 2.2 A and AA violations axe finds in what `selector` matches on `page`, one line each with the first
 * elements at fault; empty when there are none. As a11y.browser.test.ts checks the main screen, for parts shown
 * only with an account server.
 */
export async function axeViolations(page: Page, selector: string): Promise<string> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.addScriptTag({ content: AXE_SOURCE });
  const results = (await page.evaluate(
    ([include, tags]) => (window as unknown as { axe: { run(c: unknown, o: unknown): Promise<unknown> } }).axe.run(
      { include: [[include]] },
      { runOnly: { type: 'tag', values: tags }, iframes: false },
    ),
    [selector, TAGS] as const,
  )) as AxeResults;
  return results.violations
    .map((v) => `${v.id} (${v.impact}): ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(' ')}`).join('\n')}`)
    .join('\n');
}
