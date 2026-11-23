import type { SiteDocument } from '@portfolio-blog/schema-ts';
import { escapeHtml, renderHtmlDocument } from '@portfolio-blog/renderer';
import { AssetPlan, relativeHref } from './assets.js';
import { findPathConflicts, routeToPath } from './routes.js';
import type { PublishIssue, PublishOptions, PublishResult, PublishedFile, PublishedPage } from './types.js';

const HTML = 'text/html; charset=utf-8';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `https://host[/path]`, no credentials, query or fragment. Returns it without a trailing slash, or null. */
function parseSiteUrl(value: string): string | null {
  const match = /^(https?:\/\/[^\s/?#@]+)((?:\/[^\s?#]*)?)$/i.exec(value.trim());
  return match ? `${match[1]}${(match[2] ?? '').replace(/\/+$/, '')}` : null;
}

function sitemap(base: string, pages: readonly PublishedPage[]): string {
  const urls = pages
    // The 404 page is for unknown URLs; it is not something to index.
    .filter((page) => page.path !== '404.html')
    .map((page) => `  <url><loc>${escapeHtml(`${base}${page.route}`)}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

/** What each node type that needs a browser runtime becomes in a static page. */
const RUNTIME_NOTES: readonly { type: string; note: string }[] = [
  { type: 'model3d', note: 'render as empty placeholders: the 3D runtime is not part of static publishing yet' },
  { type: 'interactive', note: 'render as empty containers: no interactive behaviour is published yet' },
  { type: 'component', note: 'render as plain containers: components are not implemented yet' },
];

/**
 * Turns a document into the files of a static site: one `index.html` per page (CSS inlined, no JavaScript),
 * plus `sitemap.xml` and `robots.txt` when `siteUrl` is given. Images and models referenced by a local URL are
 * listed in `assets` and the pages already point at their copies under `assets/`; load them with `bundleAssets`.
 *
 * Pure: it only builds strings, so it runs in the editor, in Node, and in tests. It is all-or-nothing: if any
 * page cannot be published (bad or clashing route), `ok` is false and `files` is empty, so a site is never
 * published with pages silently missing. Anything merely degraded is reported in `warnings`.
 */
export function publishSite(doc: SiteDocument, options: PublishOptions = {}): PublishResult {
  const errors: PublishIssue[] = [];
  const warnings: PublishIssue[] = [];
  const pages: PublishedPage[] = [];
  const files: PublishedFile[] = [];

  let siteBase: string | null = null;
  if (options.siteUrl !== undefined && options.siteUrl !== '') {
    siteBase = parseSiteUrl(options.siteUrl);
    if (siteBase === null) {
      errors.push({ code: 'invalid-site-url', message: `"${options.siteUrl}" is not an http(s) address like https://example.com.` });
    }
  }

  const source = isRecord(doc?.pages) ? doc.pages : {};
  const routeOf = (id: string): string => {
    const page = source[id];
    return isRecord(page) && typeof page.route === 'string' ? page.route : '';
  };
  // Sorted, so a duplicate route is always blamed on the same page and output never depends on key order.
  const pageIds = Object.keys(source).sort((a, b) => {
    const byRoute = routeOf(a).localeCompare(routeOf(b), 'en');
    return byRoute !== 0 ? byRoute : a < b ? -1 : a > b ? 1 : 0;
  });

  if (pageIds.length === 0) errors.push({ code: 'no-pages', message: 'The document has no pages to publish.' });

  const claimed = new Map<string, string>(); // lowercased file path -> page id
  for (const pageId of pageIds) {
    const mapped = routeToPath(isRecord(source[pageId]) ? (source[pageId] as { route?: unknown }).route : undefined);
    if (!mapped.ok) {
      errors.push({ code: 'invalid-route', message: `Page "${pageId}" cannot be published: ${mapped.reason}.`, pageId });
      continue;
    }
    const key = mapped.path.toLowerCase();
    const other = claimed.get(key);
    if (other !== undefined) {
      errors.push({
        code: 'duplicate-route',
        message: `Pages "${other}" and "${pageId}" both publish to ${mapped.path} (routes are compared ignoring case and trailing slashes).`,
        pageId,
      });
      continue;
    }
    claimed.set(key, pageId);
    pages.push({ pageId, route: mapped.route, path: mapped.path });
  }

  for (const path of findPathConflicts(pages.map((page) => page.path))) {
    const page = pages.find((candidate) => candidate.path === path);
    errors.push({
      code: 'path-conflict',
      message: `${path} is both a file and a folder of another page.`,
      ...(page ? { pageId: page.pageId } : {}),
    });
  }

  if (errors.length > 0) return { ok: false, files: [], assets: [], pages, errors, warnings };

  const plan = new AssetPlan();
  // The 404 page is served for any unknown URL, at any depth, so it cannot use relative links. It links from the
  // site root instead: the path of `siteUrl` when given (for sites in a sub-folder), otherwise `/`.
  const rootPath = siteBase === null ? '/' : `${siteBase.replace(/^https?:\/\/[^/]+/i, '')}/`;
  for (const page of pages) {
    const assetUrl = (url: string) => {
      const target = plan.claim(url);
      if (target === null) return url;
      return page.path === '404.html' ? `${rootPath}${target}` : relativeHref(page.path, target);
    };
    const rendered = renderHtmlDocument(doc, page.pageId, {
      ...(options.lang !== undefined ? { lang: options.lang } : {}),
      ...(options.breakpoints !== undefined ? { breakpoints: options.breakpoints } : {}),
      assetUrl,
    });
    for (const warning of rendered.warnings) {
      warnings.push({ ...warning, pageId: page.pageId });
    }
    for (const { type, note } of RUNTIME_NOTES) {
      const count = rendered.html.split(`class="pb-node pb-${type}"`).length - 1;
      if (count > 0) {
        warnings.push({
          code: 'needs-runtime',
          message: `Page "${page.route}": ${type} nodes (${count}) ${note}.`,
          pageId: page.pageId,
        });
      }
    }
    files.push({ path: page.path, content: rendered.html, contentType: HTML });
  }

  if (!pages.some((page) => page.path === 'index.html')) {
    warnings.push({ code: 'no-home-page', message: 'No page has the route "/", so the site root will show nothing.' });
  }

  if (siteBase !== null) {
    files.push({ path: 'sitemap.xml', content: sitemap(siteBase, pages), contentType: 'application/xml; charset=utf-8' });
    files.push({
      path: 'robots.txt',
      content: `User-agent: *\nAllow: /\n\nSitemap: ${siteBase}/sitemap.xml\n`,
      contentType: 'text/plain; charset=utf-8',
    });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, files, assets: plan.list(), pages, errors, warnings };
}
