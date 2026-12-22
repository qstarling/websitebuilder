/**
 * @fileoverview Core document model for the portfolio blog builder platform.
 *
 * `SiteDocument` and its related types are the normalized, flat-map model used
 * across all toolchains (editor, publisher API, live website). They are NOT
 * defined here: the JSON schemas in `website/schema/` are the single source of
 * truth, and `@portfolio-blog/schema-ts` generates both the TypeScript types and
 * the runtime validator from them. This module adds factories, node helpers and
 * (de)serialization on top.
 */

import { SCHEMA_VERSION } from '@portfolio-blog/schema-ts';
import type { Node, NodeType, SiteDocument, ThemeTokens } from '@portfolio-blog/schema-ts';
import { MIGRATIONS, runMigrations, type MigrationRegistry } from './migrations.js';
import { createUniqueId } from './ids.js';
import { pointer } from './pointer.js';
import { getChildren, getDescendantIds, type ChildrenIndex } from './tree.js';
import { withoutNodes } from './animations.js';
import {
  getContentItemSchemaErrors,
  getContentListingSchemaErrors,
  getTokenSchemaErrors,
  getNodeSchemaErrors,
  getSchemaErrors,
  type ValidationError,
} from './schema-validators.js';

export { MIGRATIONS, runMigrations } from './migrations.js';
export { buildChildrenIndex, getChildren, getDescendantIds, type ChildrenIndex } from './tree.js';
export { createUniqueId } from './ids.js';
export {
  CONTENT_DEFAULTS,
  CONTENT_KINDS,
  LISTING_FIELD,
  addContentItem,
  emptyContent,
  getContent,
  getContentItem,
  getContentItems,
  isPublished,
  publishedTime,
  removeContentItem,
  routeKey,
  setContentListing,
  slugify,
  trimTrailingSlashes,
  uniqueRoute,
  updateContentItem,
  usedRoutes,
} from './content.js';
export type { ContentKind } from './content.js';
export { isRecord, own } from './records.js';
export { ASSET_ID, contentItemAssetIds, isLocalUrl, markdownAssetIds, pageAssetIds, referencedAssetIds, siteAssetIds } from './assets.js';
export { isLinkBlock } from './nodes.js';
export { getSite, withoutPageInNav, withoutSiteComponent } from './site.js';
export type { NavTarget } from './site.js';
export {
  MIN_FAVICON_SIZE,
  addNavItem,
  getSiteReferenceIssues,
  isSiteComponent,
  moveNavItem,
  navTargets,
  removeNavItem,
  setFooter,
  setHeader,
  setSiteField,
  setSiteName,
  updateNavItem,
} from './site-edits.js';
export type { SiteReferenceIssue } from './site-edits.js';
export {
  DEFAULT_TIMELINE_DURATION,
  addTimeline,
  clickSources,
  defaultKeyframes,
  getAnimationReferenceIssues,
  getTimeline,
  hasTimeline,
  isClickSource,
  nodesUsingTimeline,
  removeTimeline,
  setNodeAnimations,
  setPlayDelay,
  setScrollLink,
  setStagger,
  setTriggerSource,
  updateTimeline,
  withTrigger,
} from './animations.js';
export type { AnimationReferenceIssue } from './animations.js';
export {
  addHotspot,
  addScene,
  getAsset,
  getScene,
  getSceneReferenceIssues,
  moveHotspot,
  removeHotspot,
  reorderHotspot,
  scenesUsingAsset,
  updateHotspot,
  updateScene,
} from './scenes.js';
export type { SceneReferenceIssue } from './scenes.js';
export type { Migration, MigrationRegistry, RawDocument } from './migrations.js';

export type {
  AnimationTrigger,
  AnimationType,
  AssetRef,
  CameraLimits,
  CameraSettings,
  ColorMap,
  ContentImage,
  ContentIndex,
  ContentItem,
  ContentListing,
  DirectionalLight,
  EasingFunction,
  Hotspot,
  HotspotAction,
  Keyframe,
  LayoutRect,
  LightingSettings,
  Model3DProperties,
  ModelInfo,
  NavItem,
  Node,
  NodeAnimation,
  NodeType,
  Page,
  PointLight,
  RadiusMap,
  Scene3D,
  SceneAction,
  SceneControls,
  SceneView,
  ScrollLink,
  ScrollSource,
  ShadowMap,
  Site,
  SiteDocument,
  SiteFooter,
  SiteHeader,
  Stagger,
  SpacingMap,
  StyleRefs,
  ThemeTokens,
  Timeline,
  TypographySpec,
  VectorProperties,
  VectorShape,
  VectorShapeType,
  Vec3,
} from '@portfolio-blog/schema-ts';

/** Schema version for the site document format (defined in the site document schema). */
export { SCHEMA_VERSION };

// =============================================================================
// Factory Functions
// =============================================================================

/**
 * Creates an empty SiteDocument with default values.
 */
export function createEmptyDocument(): SiteDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    tokens: {
      colors: {
        primary: '#3b82f6',
        secondary: '#8b5cf6',
        background: 'transparent',
        surface: '#ffffff',
      },
      spacing: {
        xs: 4,
        sm: 8,
        md: 16,
        lg: 24,
        xl: 32,
        xxl: 48,
      },
      typography: {
        fontFamily: {
          sans: 'Inter, system-ui, sans-serif',
          serif: 'Georgia, Cambria, serif',
          mono: 'JetBrains Mono, SF Mono, monospace',
        },
        fontSize: {
          xs: 12,
          sm: 14,
          md: 16,
          lg: 18,
          xl: 20,
        },
        fontWeight: {
          regular: 400,
          medium: 500,
          bold: 700,
        },
        lineHeight: {
          tight: 1.25,
          normal: 1.5,
          relaxed: 1.75,
        },
      },
      radii: {
        sm: 4,
        md: 8,
        lg: 16,
        full: 9999,
      },
      shadows: {
        sm: '0 1px 2px rgba(0, 0, 0, 0.08)',
        md: '0 4px 12px rgba(0, 0, 0, 0.12)',
        lg: '0 12px 32px rgba(0, 0, 0, 0.16)',
      },
    },
    pages: {},
    nodes: {},
    animations: {},
    scenes: {},
    assets: {},
  };
}

// =============================================================================
// Node Helpers
// =============================================================================

/**
 * Creates a minimal well-formed node.
 */
export function createNode(
  id: string,
  type: NodeType,
  parentId: string | null,
  order = 0,
  properties: Record<string, unknown> = {},
): Node {
  return { id, type, parentId, order, properties };
}

/**
 * Returns the top-level nodes of a page: the nodes whose `parentId` is the page,
 * ordered by `order`. Nodes on other pages and detached nodes are not included.
 */
export function getRootNodesForPage(doc: SiteDocument, pageId: string, index?: ChildrenIndex): Node[] {
  return getChildren(doc, pageId, index);
}

/** True when `id` is already a node id or page id (as a key or an `id` field). */
function isIdInUse(doc: SiteDocument, id: string): boolean {
  const has = (map: Record<string, { id?: string }>): boolean =>
    Object.hasOwn(map, id) || Object.values(map).some((entry) => entry.id === id);
  return has(doc.nodes) || has(doc.pages);
}

/**
 * Adds a node to a document under a parent (typically a page). Returns the new
 * document and the created node. The new id never collides with an existing
 * node or page.
 */
export function addNodeToParent(
  doc: SiteDocument,
  parentId: string,
  type: NodeType,
  properties: Record<string, unknown> = {},
): { document: SiteDocument; node: Node } {
  const id = createUniqueId(type, (candidate) => isIdInUse(doc, candidate));
  // Order is the position among the parent's siblings, not the document-wide node count.
  const order = getChildren(doc, parentId).length;
  const node = createNode(id, type, parentId, order, properties);
  return {
    document: { ...doc, nodes: { ...doc.nodes, [id]: node } },
    node,
  };
}

/**
 * Removes a node and all of its descendants, returning an updated document. Plays that other nodes start from a
 * removed node are started by their own node again.
 */
export function removeNodeWithDescendants(doc: SiteDocument, id: string): SiteDocument {
  const ids = getDescendantIds(doc, id);
  ids.add(id);
  return { ...doc, nodes: withoutNodes(doc.nodes, ids) };
}

// =============================================================================
// Document Construction & Validation
// =============================================================================

/**
 * One reason a document or node is invalid. `path` is a JSON pointer to the
 * offending value (`''` for the root), relative to whatever was validated.
 */
export interface ValidationIssue {
  path: string;
  message: string;
}

/** The id-keyed maps of a document whose entries carry their own `id`. */
const ID_KEYED_MAPS = ['pages', 'nodes', 'animations', 'scenes', 'assets'] as const;

function fromSchemaErrors(errors: readonly ValidationError[], prefix = ''): ValidationIssue[] {
  return errors.map((error) => ({
    path: prefix + error.instancePath,
    message: error.message ?? `failed ${error.keyword}`,
  }));
}

/** Entries of the id-keyed maps whose key differs from their `id` field. */
function keyIdMismatches(doc: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const mapName of ID_KEYED_MAPS) {
    const map = doc[mapName];
    if (!map || typeof map !== 'object') continue;
    for (const [key, entry] of Object.entries(map as Record<string, unknown>)) {
      const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
      if (typeof id === 'string' && id !== key) {
        issues.push({
          path: pointer(mapName, key, 'id'),
          message: `id "${id}" does not match its key "${key}"`,
        });
      }
    }
  }
  return issues;
}

/** Posts or projects that reuse an id already taken earlier in the same collection. */
function duplicateContentIds(doc: Record<string, unknown>): ValidationIssue[] {
  const content = doc.content;
  if (!content || typeof content !== 'object') return [];
  const issues: ValidationIssue[] = [];
  for (const kind of ['posts', 'projects'] as const) {
    const items = (content as Record<string, unknown>)[kind];
    if (!Array.isArray(items)) continue;
    const seen = new Set<string>();
    items.forEach((item: unknown, index) => {
      const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
      if (typeof id !== 'string') return;
      if (seen.has(id)) issues.push({ path: pointer('content', kind, String(index), 'id'), message: `id "${id}" is used by another item` });
      seen.add(id);
    });
  }
  return issues;
}

/**
 * Nodes whose parent is a locked block. A locked block is a leaf: nothing under it is rendered or
 * published, so a child there could only carry assets, styles or scenes the page never shows.
 */
function childrenOfLocked(doc: Record<string, unknown>): ValidationIssue[] {
  const nodes = doc.nodes;
  if (!nodes || typeof nodes !== 'object') return [];
  const map = nodes as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  for (const [key, entry] of Object.entries(map)) {
    const parentId = entry && typeof entry === 'object' ? (entry as { parentId?: unknown }).parentId : undefined;
    if (typeof parentId !== 'string' || !Object.hasOwn(map, parentId)) continue;
    const parent = map[parentId];
    if (parent && typeof parent === 'object' && (parent as { type?: unknown }).type === 'locked') {
      issues.push({ path: pointer('nodes', key, 'parentId'), message: `parent "${parentId}" is a locked block` });
    }
  }
  return issues;
}

/** Schema errors plus key/id mismatches, without filling in any defaults. */
function collectIssues(doc: unknown): ValidationIssue[] {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return [{ path: '', message: 'must be an object' }];
  }
  const record = doc as Record<string, unknown>;
  return [...fromSchemaErrors(getSchemaErrors(doc)), ...keyIdMismatches(record), ...duplicateContentIds(record), ...childrenOfLocked(record)];
}

/** Normalizes raw data the way `createAndValidateDocument` does, and checks it. */
function checkDocument(data: unknown): { document: SiteDocument | null; issues: ValidationIssue[] } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { document: null, issues: [{ path: '', message: 'must be an object' }] };
  }

  const document = data as Partial<SiteDocument>;
  const issues: ValidationIssue[] = [];
  if (document.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '/schemaVersion', message: `must be ${SCHEMA_VERSION}` });
  }
  for (const field of ['tokens', 'pages', 'nodes', 'animations'] as const) {
    if (!document[field]) issues.push({ path: pointer(field), message: 'is required' });
  }

  const result = {
    schemaVersion: document.schemaVersion,
    tokens: document.tokens,
    pages: document.pages,
    nodes: document.nodes,
    animations: document.animations,
    scenes: document.scenes ?? {},
    assets: document.assets ?? {},
    ...(document.content === undefined ? {} : { content: document.content }),
    ...(document.site === undefined ? {} : { site: document.site }),
  } as SiteDocument;

  // Report schema problems alongside the checks above, except ones that repeat them
  // (the schema's own version and required-field errors).
  const reported = new Set(issues.map((issue) => issue.path));
  for (const issue of collectIssues(result)) {
    const repeatsMissingField =
      issue.path === '' && [...reported].some((path) => issue.message.endsWith(`'${path.slice(1)}'`));
    if (!reported.has(issue.path) && !repeatsMissingField) issues.push(issue);
  }
  return issues.length > 0 ? { document: null, issues } : { document: result, issues: [] };
}

/**
 * Creates a SiteDocument from raw data and validates it against the schema.
 * Also rejects documents whose map keys disagree with the entries' `id`
 * fields. Returns `null` when invalid; `getDocumentErrors` says why.
 */
export function createAndValidateDocument(data: unknown): SiteDocument | null {
  return checkDocument(data).document;
}

/**
 * Returns every reason `createAndValidateDocument` would reject `data` (an
 * empty array when it would accept it). Nothing is logged.
 */
export function getDocumentErrors(data: unknown): ValidationIssue[] {
  return checkDocument(data).issues;
}

/**
 * Validates a SiteDocument against the schema, including that map keys match
 * the entries' `id` fields. Unlike `createAndValidateDocument`, no defaults
 * are filled in first.
 */
export function validateDocument(doc: unknown): boolean {
  return collectIssues(doc).length === 0;
}

/**
 * Returns the reasons a single node is invalid (empty when it is valid), so a
 * caller can check one edited node without validating the whole document.
 * Paths are relative to the node, e.g. `/properties`. When `key` is given, the
 * node's `id` must also equal it.
 */
export function getNodeErrors(node: unknown, key?: string): ValidationIssue[] {
  const issues = fromSchemaErrors(getNodeSchemaErrors(node));
  const id = node && typeof node === 'object' ? (node as { id?: unknown }).id : undefined;
  if (key !== undefined && typeof id === 'string' && id !== key) {
    issues.push({ path: '/id', message: `id "${id}" does not match its key "${key}"` });
  }
  return issues;
}

/**
 * Returns the reasons a single post or project is invalid (empty when it is valid), so an
 * edit to one item can be checked without validating the whole document. Paths are relative
 * to the item, e.g. `/coverImage/url`. Whether its id is unique is not checked here.
 */
export function getContentItemErrors(item: unknown): ValidationIssue[] {
  return fromSchemaErrors(getContentItemSchemaErrors(item));
}

/** The reasons a collection's listing settings are invalid (empty when they are valid). */
export function getContentListingErrors(listing: unknown): ValidationIssue[] {
  return fromSchemaErrors(getContentListingSchemaErrors(listing));
}

/**
 * The reasons a document's theme tokens are invalid (empty when they are valid), so a theme edit
 * can be checked without validating the whole document. Paths are relative to `tokens`.
 */
export function getTokenErrors(tokens: unknown): ValidationIssue[] {
  return fromSchemaErrors(getTokenSchemaErrors(tokens));
}

/** True when a single node is valid; see `getNodeErrors`. */
export function validateNode(node: unknown, key?: string): boolean {
  return getNodeErrors(node, key).length === 0;
}

/**
 * Gets the default theme tokens.
 */
export function getDefaultTokens(): ThemeTokens {
  return createEmptyDocument().tokens;
}

/** Token overrides: any subset of any token group, merged over the defaults. */
export type TokenOverrides = {
  colors?: Partial<ThemeTokens['colors']>;
  spacing?: Partial<ThemeTokens['spacing']>;
  typography?: {
    [K in keyof ThemeTokens['typography']]?: Partial<ThemeTokens['typography'][K]>;
  };
  radii?: Partial<NonNullable<ThemeTokens['radii']>>;
  shadows?: Partial<NonNullable<ThemeTokens['shadows']>>;
};

/**
 * Creates a document with custom tokens.
 */
export function createWithTokens(tokens: TokenOverrides): SiteDocument {
  const base = createEmptyDocument();
  return {
    ...base,
    tokens: {
      colors: { ...base.tokens.colors, ...(tokens.colors ?? {}) },
      spacing: { ...base.tokens.spacing, ...(tokens.spacing ?? {}) },
      typography: {
        ...base.tokens.typography,
        ...(tokens.typography ?? {}),
        fontFamily: {
          ...base.tokens.typography.fontFamily,
          ...(tokens.typography?.fontFamily ?? {}),
        },
        fontSize: {
          ...base.tokens.typography.fontSize,
          ...(tokens.typography?.fontSize ?? {}),
        },
        fontWeight: {
          ...base.tokens.typography.fontWeight,
          ...(tokens.typography?.fontWeight ?? {}),
        },
        lineHeight: {
          ...base.tokens.typography.lineHeight,
          ...(tokens.typography?.lineHeight ?? {}),
        },
      },
      radii: { ...base.tokens.radii!, ...(tokens.radii ?? {}) },
      shadows: { ...base.tokens.shadows!, ...(tokens.shadows ?? {}) },
    },
  };
}

// =============================================================================
// Serialization & Migration
// =============================================================================

/**
 * Migrates a document to the current schema version, then validates it.
 *
 * Older versions are upgraded through the chain in `migrations.ts`; documents
 * with no complete chain, or from a newer version, are rejected (`null`) rather
 * than silently accepted. `registry` exists so the mechanism can be tested.
 */
export function migrateDocument(
  data: unknown,
  registry: MigrationRegistry = MIGRATIONS,
): SiteDocument | null {
  const migrated = runMigrations(data, SCHEMA_VERSION, registry);
  return migrated ? createAndValidateDocument(migrated) : null;
}

/**
 * Serializes and validates a document before writing it to JSON.
 */
export function serializeDocument(doc: unknown): string | null {
  const validated = createAndValidateDocument(doc);
  if (!validated) {
    return null;
  }

  try {
    return JSON.stringify(validated);
  } catch {
    return null;
  }
}

/**
 * Parses, migrates, and validates a JSON document.
 */
export function parseDocument(json: string): SiteDocument | null {
  try {
    return migrateDocument(JSON.parse(json) as unknown);
  } catch {
    return null;
  }
}
