/**
 * Coverage of the editor's own source from its browser tests (see scripts/browser-coverage.mjs): the components (.tsx)
 * run only in Chromium, where vitest's coverage cannot see them. Vite serves the editor's modules at /src/, each with
 * its source map inline; dependencies and other packages come from elsewhere and are left out.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserCoverage } from '../../../scripts/browser-coverage.mjs';

const editorRoot = fileURLToPath(new URL('..', import.meta.url));

export const { startCoverage, takeCoverage, markSkipped, writeCoverage } = browserCoverage({
  package: 'apps/editor',
  file: ({ pathname }) => (pathname.startsWith('/src/') && !pathname.endsWith('.test.ts') ? join(editorRoot, pathname) : null),
});
