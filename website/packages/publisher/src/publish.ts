import { isLocalUrl, isPublished, isRecord, own, pageAssetIds, siteAssetIds } from '@portfolio-blog/document/helpers';
import type { SiteDocument } from '@portfolio-blog/schema-ts';
import {
  LEAF_TYPES,
  MOTION_SCRIPT,
  assetFiles,
  collectTags,
  escapeHtml,
  getListing,
  markdownAssetIdsResolved,
  normalizeBasePath,
  pictureSources,
  publishedItems,
  renderContentItemDocument,
  renderContentListingDocument,
  renderHtmlDocument,
  renderTagIndexDocument,
  renderTagPageDocument,
  shareVariant,
  tagIndexRoute,
  tagRoute,
  type ContentKind,
  type HtmlDocumentOptions,
  type RenderResult,
  type RenderWarning,
} from '@portfolio-blog/renderer';
import { FEED_PATH, rssFeed, type FeedEntry } from './feed.js';
import { findPathConflicts, routeToPath } from './routes.js';
import { readPuzzleRuntime, type PuzzleRuntime } from './locks.js';
import { modelFile, readSceneRuntime, sceneAssetIds, type SceneRuntime } from './scenes.js';
import type { PublishIssue, PublishOptions, PublishResult, PublishedAsset, PublishedFile, PublishedPage } from './types.js';

const HTML = 'text/html; charset=utf-8';

/** `https://host[/path]`, no credentials, query or fragment. Returns the origin and the path, or null. */
function parseSiteUrl(value: string): { origin: string; path: string } | null {
  const match = /^(https?:\/\/[^\s/?#@]+)((?:\/[^\s?#]*)?)$/i.exec(value.trim());
  return match ? { origin: match[1] ?? '', path: match[2] ?? '' } : null;
}

function sitemap(base: string, pages: readonly PublishedPage[]): string {
  const urls = pages
    // The 404 page is for unknown URLs; it is not something to index.
    .filter((page) => page.path !== '404.html')
    .map((page) => {
      const lastmod = page.lastModified === undefined ? '' : `<lastmod>${escapeHtml(page.lastModified)}</lastmod>`;
      return `  <url><loc>${escapeHtml(`${base}${page.route}`)}</loc>${lastmod}</url>`;
    });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

const COLLECTIONS: readonly ContentKind[] = ['posts', 'projects'];

/** Something that publishes to a route: a page, a published post or project, or a listing. */
interface Target {
  entry: Omit<PublishedPage, 'route' | 'path'>;
  route: unknown;
  /** How messages name it, e.g. `page "about"` or `post "hello"`. */
  label: string;
}

const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The ids an issue about `target` carries. */
function issueContext(target: Target): Pick<PublishIssue, 'pageId' | 'contentId' | 'collection'> {
  const { entry } = target;
  if (entry.kind === 'page') return { pageId: entry.pageId! };
  return { collection: entry.collection!, ...(entry.contentId === undefined ? {} : { contentId: entry.contentId }) };
}

/** A publication time as a full ISO timestamp, or undefined when there is none. */
function isoTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** The folder bundled asset files go in, at the site root. */
export const ASSETS_DIR = 'assets';

/**
 * Where the script that starts `in-view` animations and toggles `click` ones is written, named like the asset files by
 * the first 12 hex digits of its SHA-256, so it can be cached forever and a new version gets a new name. A test checks
 * the digits against the script, since publishing is synchronous and cannot hash it here.
 */
export const MOTION_SCRIPT_PATH = `${ASSETS_DIR}/motion.348b4f064360.js`;

type AssetRefs = NonNullable<SiteDocument['assets']>[string][];

/** Each node's children, by parent id. */
function childrenByParent(nodes: Record<string, unknown>): Map<string, Record<string, unknown>[]> {
  const children = new Map<string, Record<string, unknown>[]>();
  for (const node of Object.values(nodes)) {
    if (!isRecord(node) || typeof node.parentId !== 'string') continue;
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  return children;
}

/**
 * Assets the published pages show, sorted by id: images on image nodes, and the models and posters of the scenes
 * `model3d` nodes show, in the pages' node trees, the trees of the components their instances show, and the
 * `components` the site header and footer show; and `more` (see {@link pageAssetIdsOf}). Assets only shown by
 * detached nodes, unused components or drafts are not published.
 */
function usedAssets(doc: SiteDocument, pageIds: readonly string[], components: readonly string[], more: readonly string[]): AssetRefs {
  if (!isRecord(doc)) return [];
  const assets = isRecord(doc.assets) ? doc.assets : {};
  const nodes = isRecord(doc.nodes) ? doc.nodes : {};
  const children = childrenByParent(nodes);
  const ids = new Set<string>();
  const seen = new Set<string>();
  // Each entry says whether it is a page: a page's id may also be a detached node's, which is no root of the page's.
  const queue: [string, boolean][] = pageIds.map((id) => [id, true]);
  const visit = (node: Record<string, unknown>) => {
    const props = isRecord(node.properties) ? node.properties : {};
    if (node.type === 'image' && typeof props.assetId === 'string' && Object.hasOwn(assets, props.assetId)) ids.add(props.assetId);
    for (const id of sceneAssetIds(doc, node)) if (Object.hasOwn(assets, id)) ids.add(id);
  };
  // A component renders in place, so its root node counts too, then its subtree.
  const enterComponent = (id: unknown) => {
    const component = typeof id === 'string' && Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    if (!isRecord(component) || component.parentId !== null) return;
    visit(component);
    queue.push([id as string, false]);
  };
  components.forEach(enterComponent);
  for (const id of more) if (Object.hasOwn(assets, id)) ids.add(id);
  while (queue.length > 0) {
    const [parent, page] = queue.pop()!;
    if (seen.has(`${page}:${parent}`)) continue;
    seen.add(`${page}:${parent}`);
    // A component whose root is itself an instance (the header showing `brand`, an alias of `logo`) shows that one.
    const root = !page && Object.hasOwn(nodes, parent) ? nodes[parent] : undefined;
    if (isRecord(root) && root.parentId === null && root.type === 'component' && isRecord(root.properties)) enterComponent(root.properties.component);
    // Nor are a leaf's children rendered when the leaf is a component's root.
    if (isRecord(root) && root.parentId === null && typeof root.type === 'string' && LEAF_TYPES.has(root.type)) continue;
    for (const node of children.get(parent) ?? []) {
      if (typeof node.id !== 'string') continue;
      // A leaf's children are not rendered, so what they show is not published.
      if (typeof node.type !== 'string' || !LEAF_TYPES.has(node.type)) queue.push([node.id, false]);
      visit(node);
      if (node.type === 'component' && isRecord(node.properties)) enterComponent(node.properties.component);
    }
  }
  return [...ids].sort().map((id) => assets[id]!).filter(isRecord) as AssetRefs;
}

/**
 * The components the site header and footer show, when some published page has them: any post, project, listing or
 * tag page, or a page whose layout is not `bare`.
 */
function chromeComponents(doc: SiteDocument, pages: readonly PublishedPage[]): string[] {
  const site = isRecord(doc?.site) ? doc.site : {};
  const bare = (page: PublishedPage) => page.kind === 'page' && (doc.pages as Record<string, { layout?: unknown }>)[page.pageId!]?.layout === 'bare';
  if (pages.every(bare)) return [];
  return [site.header, site.footer].flatMap((region) => (isRecord(region) && typeof region.component === 'string' ? [region.component] : []));
}

/** What a published page is made from: the document's page, or the post or project; nothing for a generated page. */
function sourceOf(doc: SiteDocument, page: PublishedPage): unknown {
  if (page.kind === 'page') return own(doc.pages as Record<string, unknown>, page.pageId!);
  if (page.kind !== 'post' && page.kind !== 'project') return undefined;
  const items = isRecord(doc.content) ? doc.content[page.collection!] : undefined;
  return Array.isArray(items) ? items.find((item: unknown) => isRecord(item) && item.id === page.contentId) : undefined;
}

/**
 * A post's or project's cover and the `asset:` images its body shows. Document's `contentItemAssetIds` is a superset,
 * right for keeping assets in the editor; an image written in a code span shows as text and is not bundled.
 */
function shownItemAssetIds(item: unknown): string[] {
  if (!isRecord(item)) return [];
  const cover = isRecord(item.coverImage) && typeof item.coverImage.assetId === 'string' ? [item.coverImage.assetId] : [];
  return [...cover, ...(typeof item.body === 'string' ? markdownAssetIdsResolved(item.body) : [])];
}

/**
 * The assets published pages show outside their node trees: the covers and `asset:` images of published posts and
 * projects, published pages' share images, and the site's share image and icon, which every page's head names.
 */
function pageAssetIdsOf(doc: SiteDocument, pages: readonly PublishedPage[]): string[] {
  const fromPages = pages.flatMap((page) => (page.kind === 'page' ? pageAssetIds : shownItemAssetIds)(sourceOf(doc, page)));
  return [...siteAssetIds(doc), ...fromPages];
}

/** The asset ids published pages may share (`og:image`): covers, pages' share images and the site's. */
function shareAssetIds(doc: SiteDocument, pages: readonly PublishedPage[]): Set<string> {
  const siteImage = isRecord(doc.site) && typeof doc.site.image === 'string' ? [doc.site.image] : [];
  return new Set([...siteImage, ...pages.flatMap((page) => {
    const source = sourceOf(doc, page);
    if (page.kind === 'page') return pageAssetIds(source);
    const cover = isRecord(source) ? source.coverImage : undefined;
    return isRecord(cover) && typeof cover.assetId === 'string' ? [cover.assetId] : [];
  })]);
}

/**
 * The share images published pages name that only this computer serves, which link previews cannot fetch. Checked
 * when the site's address is known and the assets are not bundled.
 */
function privateShareImages(doc: SiteDocument, pages: readonly PublishedPage[], assets: AssetRefs): PublishIssue[] {
  const shared = shareAssetIds(doc, pages);
  return assets.flatMap((asset): PublishIssue[] => {
    const variant = asset.type === 'image' && shared.has(asset.id) ? shareVariant(asset) : undefined;
    if (variant === undefined || !isLocalUrl(variant.url)) return [];
    return [{
      code: 'share-image-not-public',
      message: `Image "${asset.id}" is a share image served from this computer, so link previews cannot show it. Bundle the assets into the site, or run the asset pipeline at a public address.`,
      assetId: asset.id,
    }];
  });
}

/** Whether an image's pages, with the assets bundled, link only files copied into the site. */
function imageBundled(asset: AssetRefs[number]): boolean {
  const picture = pictureSources(asset, '', `/${ASSETS_DIR}`);
  if (picture === undefined) return false;
  const srcsets = [picture.srcset ?? '', ...picture.sources.map((source) => source.srcset)];
  const urls = [picture.src, ...srcsets.flatMap((srcset) => srcset.split(', ').map((entry) => entry.split(' ')[0]!))];
  return urls.every((url) => url === '' || url.startsWith(`/${ASSETS_DIR}/`));
}

/** The files to bundle for `assets`, once each, sorted by path: image variants, and models' GLBs. */
function bundledAssets(assets: AssetRefs): PublishedAsset[] {
  const byPath = new Map<string, PublishedAsset>();
  for (const asset of assets) {
    const model = modelFile(asset);
    if (model && !byPath.has(model.path)) byPath.set(model.path, model);
    for (const variant of assetFiles(asset)) {
      const path = `${ASSETS_DIR}/${variant.file!}`;
      const existing = byPath.get(path);
      if (existing === undefined) {
        byPath.set(path, {
          path,
          file: variant.file!,
          url: variant.url,
          ...(variant.sha256 !== undefined ? { sha256: variant.sha256 } : {}),
          mimeType: variant.mimeType,
          assetId: asset.id,
        });
      } else if (existing.sha256 === undefined && variant.sha256 !== undefined) {
        // The same file listed by another asset that knows its full hash: check against that.
        existing.sha256 = variant.sha256;
      }
    }
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Adds a page's render warnings to `warnings`, with the page or post they came from. A warning about the site's
 * header, footer or navigation (`site`) is the same on every page, so it is added once, about no page.
 */
function warningReporter(warnings: PublishIssue[]) {
  const seen = new Set<string>();
  return {
    report({ site, body: _body, ...warning }: RenderWarning, about: Pick<PublishIssue, 'pageId' | 'contentId' | 'collection'>): void {
      if (!site) {
        warnings.push({ ...warning, ...about });
        return;
      }
      const key = JSON.stringify([warning.code, warning.message, warning.nodeId]);
      if (!seen.has(key)) warnings.push(warning);
      seen.add(key);
    },
  };
}

/**
 * Turns a document into the files of a static site: one `index.html` per page (CSS inlined, no JavaScript but the
 * small motion script at {@link MOTION_SCRIPT_PATH} on pages with `in-view` or `click` animations or scroll-linked
 * ones that may fall back to playing in view; the rest are plain CSS),
 * one per published post and project, one per collection listing, and for a collection with a listing one per
 * tag plus a tag index. When `siteUrl` is given it also writes `sitemap.xml`, `robots.txt`, and (when the posts
 * have a listing) an RSS feed of the newest posts at `feed.xml`, which every page links to.
 * Draft posts and projects (no `publishedAt`) are left out, and so are scheduled ones (dated after `options.now`,
 * which defaults to the current time) and tags only drafts and scheduled items use.
 *
 * Pure apart from reading the clock when `now` is left out: it only builds strings, so it runs in the editor,
 * in Node, and in tests. It is all-or-nothing: if any
 * page cannot be published (bad or clashing route), `ok` is false and `files` is empty, so a site is never
 * published with pages silently missing. Anything merely degraded is reported in `warnings`.
 */
export function publishSite(doc: SiteDocument, options: PublishOptions = {}): PublishResult {
  const errors: PublishIssue[] = [];
  const warnings: PublishIssue[] = [];
  const pages: PublishedPage[] = [];
  const files: PublishedFile[] = [];

  // The base path comes from `basePath`, or else from the path of `siteUrl`; when both are given they must agree.
  let basePath: string | null = '';
  if (options.basePath !== undefined) {
    basePath = normalizeBasePath(options.basePath);
    if (basePath === null) {
      errors.push({
        code: 'invalid-base-path',
        message: `"${options.basePath}" is not a base path like /blog (letters, digits, "-", ".", "_" and "~" in each part).`,
      });
    }
  }
  let siteBase: string | null = null;
  if (options.siteUrl !== undefined && options.siteUrl !== '') {
    const site = parseSiteUrl(options.siteUrl);
    if (site === null) {
      errors.push({ code: 'invalid-site-url', message: `"${options.siteUrl}" is not an http(s) address like https://example.com.` });
    } else {
      const sitePath = normalizeBasePath(site.path);
      if (sitePath === null) {
        errors.push({
          code: 'invalid-site-url',
          message: `The path of "${options.siteUrl}" cannot be used as a base path; use letters, digits, "-", ".", "_" and "~" in each part.`,
        });
      } else if (options.basePath === undefined) {
        basePath = sitePath;
      } else if (basePath !== null && sitePath !== '' && sitePath !== basePath) {
        errors.push({
          code: 'base-path-mismatch',
          message: `The site address ends in "${sitePath}" but the base path is "${basePath}"; they must match (or leave the path off the address).`,
        });
      }
      if (basePath !== null) siteBase = `${site.origin}${basePath}`;
    }
  }

  // Items dated after this are scheduled, not published yet.
  const nowValue = options.now === undefined ? Date.now() : options.now instanceof Date ? options.now.getTime() : options.now;
  const nowTime = typeof nowValue === 'number' ? nowValue : typeof nowValue === 'string' ? Date.parse(nowValue) : Number.NaN;
  if (!Number.isFinite(nowTime)) {
    errors.push({ code: 'invalid-now', message: `"${String(options.now)}" is not a time to publish as of; use a Date, ms since 1970, or an ISO timestamp.` });
  }
  const now = Number.isFinite(nowTime) ? nowTime : Date.now();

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

  // Pages first, then listings, then posts and projects: when a route is taken twice, the
  // generated page is the one blamed, since the document's own pages are what the user laid out.
  const targets: Target[] = pageIds.map((pageId) => ({
    entry: { kind: 'page', pageId },
    route: isRecord(source[pageId]) ? (source[pageId] as { route?: unknown }).route : undefined,
    label: `page "${pageId}"`,
  }));
  for (const collection of COLLECTIONS) {
    const items = doc && isRecord(doc) ? publishedItems(doc, collection, now) : [];
    if (doc && isRecord(doc)) {
      const kind = collection === 'posts' ? 'Post' : 'Project';
      const scheduled = publishedItems(doc, collection).filter((item) => !isPublished(item, now));
      for (const item of scheduled.reverse()) {
        warnings.push({
          code: 'scheduled',
          message: `${kind} "${item.title}" is dated ${isoTime(item.publishedAt)}, which has not come yet, so it was left out. Publish again on or after that date to include it.`,
          collection,
          contentId: item.id,
        });
      }
    }
    const listing = doc && isRecord(doc) ? getListing(doc, collection) : undefined;
    if (listing) {
      const newest = items[0] === undefined ? undefined : isoTime(items[0].publishedAt);
      targets.push({
        entry: { kind: 'listing', collection, ...(newest === undefined ? {} : { lastModified: newest }) },
        route: listing.route,
        label: `the ${collection} listing`,
      });
    }
    const kind = collection === 'posts' ? 'post' : 'project';
    for (const item of [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const lastModified = isoTime(item.publishedAt);
      targets.push({
        entry: { kind, contentId: item.id, collection, ...(lastModified === undefined ? {} : { lastModified }) },
        route: item.route,
        label: `${kind} "${item.id}"`,
      });
    }
  }

  // Tag pages last: they are generated from the tags, so a clash is blamed on them.
  for (const collection of COLLECTIONS) {
    const listing = doc && isRecord(doc) ? getListing(doc, collection) : undefined;
    // A listing whose route is unusable is already reported; its tag pages would only repeat that.
    if (!listing || !routeToPath(listing.route).ok) continue;
    const tags = collectTags(doc, collection, now);
    if (tags.length === 0) continue;
    const newestOf = (items: readonly { publishedAt?: unknown }[]) => (items[0] === undefined ? undefined : isoTime(items[0].publishedAt));
    const newest = newestOf(publishedItems(doc, collection, now));
    targets.push({
      entry: { kind: 'tag-index', collection, ...(newest === undefined ? {} : { lastModified: newest }) },
      route: tagIndexRoute(listing.route),
      label: `the ${collection} tag index`,
    });
    for (const entry of tags) {
      const lastModified = newestOf(entry.items);
      targets.push({
        entry: { kind: 'tag', collection, tag: entry.slug, ...(lastModified === undefined ? {} : { lastModified }) },
        route: tagRoute(listing.route, entry.slug),
        label: `the ${collection} tag "${entry.name}"`,
      });
    }
  }

  if (targets.length === 0) errors.push({ code: 'no-pages', message: 'The document has no pages to publish.' });

  const claimed = new Map<string, Target>(); // lowercased file path -> what publishes there
  const mappedTargets: Target[] = [];
  for (const target of targets) {
    const about = issueContext(target);
    const mapped = routeToPath(target.route);
    if (!mapped.ok) {
      errors.push({ code: 'invalid-route', message: `${capitalise(target.label)} cannot be published: ${mapped.reason}.`, ...about });
      continue;
    }
    const key = mapped.path.toLowerCase();
    const other = claimed.get(key);
    if (other !== undefined) {
      const both = other.entry.kind === 'page' && target.entry.kind === 'page'
        ? `Pages "${other.entry.pageId}" and "${target.entry.pageId}"`
        : `${capitalise(other.label)} and ${target.label}`;
      errors.push({
        code: 'duplicate-route',
        message: `${both} both publish to ${mapped.path} (routes are compared ignoring case and trailing slashes).`,
        ...about,
      });
      continue;
    }
    claimed.set(key, target);
    mappedTargets.push(target);
    pages.push({ ...target.entry, route: mapped.route, path: mapped.path });
  }

  for (const { file, nested } of findPathConflicts(pages.map((page) => page.path))) {
    const fileIndex = pages.findIndex((candidate) => candidate.path === file);
    const nestedIndex = pages.findIndex((candidate) => candidate.path === nested);
    const describe = (index: number) => {
      const page = pages[index];
      const target = mappedTargets[index];
      if (!page || !target) return 'another page';
      return target.entry.kind === 'page' ? `page "${page.route}"` : `${target.label} ("${page.route}")`;
    };
    const nestedTarget = mappedTargets[nestedIndex];
    errors.push({
      code: 'path-conflict',
      message: `${file} would be both the file for ${describe(fileIndex)} and the folder for ${describe(nestedIndex)} (${nested}).`,
      ...(nestedTarget ? issueContext(nestedTarget) : {}),
    });
  }

  const publishedPageIds = pages.flatMap((page) => (page.kind === 'page' ? [page.pageId!] : []));
  const usedAssetRefs = usedAssets(doc, publishedPageIds, chromeComponents(doc, pages), pageAssetIdsOf(doc, pages));
  const assets = options.bundleAssets === true ? bundledAssets(usedAssetRefs) : [];
  let sceneRuntime: SceneRuntime | undefined;
  if (options.sceneRuntime !== undefined) {
    const read = readSceneRuntime(options.sceneRuntime);
    if (typeof read === 'string') errors.push({ code: 'missing-scene-runtime', message: read });
    else sceneRuntime = read;
  }
  let puzzleRuntime: PuzzleRuntime | undefined;
  if (options.puzzleRuntime !== undefined) {
    const read = readPuzzleRuntime(options.puzzleRuntime);
    if (typeof read === 'string') errors.push({ code: 'missing-puzzle-runtime', message: read });
    else puzzleRuntime = read;
  }
  // A page whose folder is named like an asset file would turn that file into a folder. The scripts' paths are
  // reserved whether or not a page needs them, so whether a route is allowed never depends on what the pages show.
  const assetPaths = new Set([
    ...assets.map((asset) => asset.path.toLowerCase()),
    MOTION_SCRIPT_PATH.toLowerCase(),
    ...[...(sceneRuntime?.files ?? []), ...(puzzleRuntime?.files ?? [])].map((file) => file.path.toLowerCase()),
  ]);
  for (const [index, page] of pages.entries()) {
    const path = page.path.toLowerCase();
    const clash = [...assetPaths].find((asset) => path === asset || path.startsWith(`${asset}/`));
    const target = mappedTargets[index];
    if (clash !== undefined && target !== undefined) {
      errors.push({
        code: 'path-conflict',
        message: `${capitalise(target.label)} ("${page.route}") publishes inside ${clash}, which is a file the site needs.`,
        ...issueContext(target),
      });
    }
  }

  if (errors.length > 0) return { ok: false, files: [], pages, assets: [], errors, warnings };

  for (const asset of usedAssetRefs) {
    // A model the pipeline never processed (one a version 8 document linked by URL) has no file to copy, and an image
    // whose pages would still link a file not copied (one without variants) is not bundled either.
    const bundled = options.bundleAssets === true
      && (asset.type === 'model' ? modelFile(asset) !== undefined : asset.type !== 'image' || imageBundled(asset));
    if (options.bundleAssets === true && !bundled && asset.type === 'model') {
      warnings.push({
        code: 'model-not-bundled',
        message: `Model "${asset.id}" was not processed by the asset pipeline, so it is linked from ${asset.url} instead of copied into the site. Upload it again to bundle it.`,
        assetId: asset.id,
      });
    }
    if (bundled) continue;
    const urls: unknown[] = [asset.url, ...(Array.isArray(asset.variants) ? asset.variants.map((variant: unknown) => (isRecord(variant) ? variant.url : undefined)) : [])];
    const local = urls.find((url): url is string => typeof url === 'string' && isLocalUrl(url));
    if (local !== undefined) {
      const host = local.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
      warnings.push({
        code: 'local-asset',
        message: `${asset.type === 'model' ? 'Model' : 'Image'} "${asset.id}" is served from this computer (${host}), which visitors cannot reach. Bundle the assets into the site, or run the asset pipeline at a public address.`,
        assetId: asset.id,
      });
    }
  }

  if (siteBase !== null && options.bundleAssets !== true) warnings.push(...privateShareImages(doc, pages, usedAssetRefs));

  // The feed needs absolute links, so it is only written when the site's address is known.
  const postsListing = getListing(doc, 'posts');
  const postsListingPage = pages.find((page) => page.kind === 'listing' && page.collection === 'posts');
  const feedTitle = postsListing === undefined ? '' : String(postsListing.title ?? '') || 'Posts';
  const writeFeed = siteBase !== null && postsListing !== undefined && postsListingPage !== undefined;

  const renderOptions: HtmlDocumentOptions = {
    ...(options.lang !== undefined ? { lang: options.lang } : {}),
    ...(options.breakpoints !== undefined ? { breakpoints: options.breakpoints } : {}),
    basePath: basePath ?? '',
    ...(options.bundleAssets === true ? { assetPath: `/${ASSETS_DIR}` } : {}),
    now,
    ...(writeFeed ? { feed: { href: `${siteBase}/${FEED_PATH}`, title: feedTitle } } : {}),
    motionScript: `${basePath ?? ''}/${MOTION_SCRIPT_PATH}`,
    ...(sceneRuntime === undefined
      ? {}
      : { sceneBootScript: `${basePath ?? ''}/${sceneRuntime.boot}`, sceneWasm: `${basePath ?? ''}/${sceneRuntime.wasm}` }),
    ...(puzzleRuntime === undefined ? {} : { lockBootScript: `${basePath ?? ''}/${puzzleRuntime.boot}` }),
  };
  // With the site's address, each page's head names its canonical address: its `<loc>` in the sitemap. The 404 page
  // is for unknown addresses, so it has none.
  const pageOptions = (page: PublishedPage): HtmlDocumentOptions =>
    siteBase === null || page.path === '404.html' ? renderOptions : { ...renderOptions, siteUrl: siteBase, canonical: `${siteBase}${page.route}` };
  let needsMotionScript = false;
  const scenePages: string[] = [];
  const lockPages: string[] = [];
  const siteWarnings = warningReporter(warnings);
  for (const page of pages) {
    let rendered: RenderResult;
    if (page.kind === 'page') {
      rendered = renderHtmlDocument(doc, page.pageId!, pageOptions(page));
    } else if (page.kind === 'listing') {
      rendered = renderContentListingDocument(doc, page.collection!, pageOptions(page));
    } else if (page.kind === 'tag-index') {
      rendered = renderTagIndexDocument(doc, page.collection!, pageOptions(page));
    } else if (page.kind === 'tag') {
      rendered = renderTagPageDocument(doc, page.collection!, page.tag!, pageOptions(page));
    } else {
      rendered = renderContentItemDocument(doc, page.collection!, page.contentId!, pageOptions(page));
    }
    const about: Pick<PublishIssue, 'pageId' | 'contentId' | 'collection'> =
      page.kind === 'page'
        ? { pageId: page.pageId! }
        : { collection: page.collection!, ...(page.contentId === undefined ? {} : { contentId: page.contentId }) };
    for (const warning of rendered.warnings) siteWarnings.report(warning, about);
    if (rendered.motionScript) needsMotionScript = true;
    if (rendered.scenes) scenePages.push(page.route);
    if (rendered.locks) lockPages.push(page.route);
    files.push({ path: page.path, content: rendered.html, contentType: HTML });
  }

  // Only sites with animations that need it get the script; every other site stays free of JavaScript.
  if (needsMotionScript) {
    files.push({ path: MOTION_SCRIPT_PATH, content: MOTION_SCRIPT, contentType: 'text/javascript; charset=utf-8' });
  }

  // Likewise the scene runtime, only for sites with a 3D scene. Without it they would publish as posters with no way
  // to load, so publishing stops instead.
  if (scenePages.length > 0) {
    if (sceneRuntime === undefined) {
      errors.push({
        code: 'missing-scene-runtime',
        message: `Pages with 3D scenes (${scenePages.join(', ')}) need the scene runtime, which was not given (PublishOptions.sceneRuntime, from @portfolio-blog/scene-runtime/files).`,
      });
      return { ok: false, files: [], pages, assets: [], errors, warnings };
    }
    files.push(...sceneRuntime.files);
    warnings.push({
      code: 'needs-wasm-csp',
      message: "Pages with 3D scenes need script-src 'self' 'wasm-unsafe-eval' if the host sends a Content Security Policy, and img-src and connect-src to allow blob: for models with embedded textures. Under a stricter policy they show their poster and hotspot list.",
    });
  }

  // And the puzzle runtime, only for sites with a locked block, which would otherwise publish with no way to open it.
  // It needs no CSP beyond script-src 'self': no inline script, no eval, no Wasm.
  if (lockPages.length > 0) {
    if (puzzleRuntime === undefined) {
      errors.push({
        code: 'missing-puzzle-runtime',
        message: `Pages with locked content (${lockPages.join(', ')}) need the puzzle runtime, which was not given (PublishOptions.puzzleRuntime, from @portfolio-blog/puzzle-runtime/files).`,
      });
      return { ok: false, files: [], pages, assets: [], errors, warnings };
    }
    files.push(...puzzleRuntime.files);
  }

  if (!pages.some((page) => page.path === 'index.html')) {
    warnings.push({ code: 'no-home-page', message: 'No page has the route "/", so the site root will show nothing.' });
  }

  if (writeFeed) {
    const routes = new Map(pages.filter((page) => page.kind === 'post').map((page) => [page.contentId!, page.route]));
    const entries: FeedEntry[] = publishedItems(doc, 'posts', now).flatMap((item) => {
      const route = routes.get(item.id);
      return route === undefined ? [] : [{ item, route }];
    });
    files.push({
      path: FEED_PATH,
      content: rssFeed({
        siteBase: siteBase!,
        listing: postsListing!,
        listingRoute: postsListingPage!.route,
        entries,
        lang: options.lang ?? 'en',
        assets: doc.assets,
        ...(renderOptions.assetPath === undefined ? {} : { assetPath: renderOptions.assetPath }),
      }),
      contentType: 'application/rss+xml; charset=utf-8',
    });
  }

  if (siteBase !== null) {
    files.push({ path: 'sitemap.xml', content: sitemap(siteBase, pages), contentType: 'application/xml; charset=utf-8' });
    if (basePath === '') {
      files.push({
        path: 'robots.txt',
        content: `User-agent: *\nAllow: /\n\nSitemap: ${siteBase}/sitemap.xml\n`,
        contentType: 'text/plain; charset=utf-8',
      });
    } else {
      // Crawlers only read robots.txt at the domain root, so one under a subpath would be ignored.
      warnings.push({
        code: 'no-robots-txt',
        message: `robots.txt was not written: crawlers only read it at the domain root, not under ${basePath}. Submit ${siteBase}/sitemap.xml to search engines directly.`,
      });
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, files, pages, assets, errors, warnings };
}
