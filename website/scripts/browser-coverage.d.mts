/** The part of Playwright's `Page` this uses (Chromium's), so the declarations need no Playwright of their own. */
interface Page {
  readonly coverage: {
    startJSCoverage(options: { resetOnNavigation: boolean }): Promise<void>;
    stopJSCoverage(): Promise<unknown[]>;
  };
}

export interface BrowserCoverage {
  /** Whether PB_BROWSER_COVERAGE asks for coverage. */
  readonly enabled: boolean;
  startCoverage(page: Page): Promise<void>;
  takeCoverage(page: Page): Promise<void>;
  markSkipped(suite: string, reason: string): Promise<void>;
  writeCoverage(suite: string): Promise<void>;
}

export function browserCoverage(options: {
  /** The package the floors in scripts/coverage-floors.json name, e.g. `apps/editor`. */
  package: string;
  /** For a script a page loaded, the path its inline source map's sources are relative to, or null to leave it out. */
  file(url: URL): string | null;
}): BrowserCoverage;
