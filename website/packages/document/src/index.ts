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
import { validateSchema } from './schema-validators.js';

export { MIGRATIONS, runMigrations } from './migrations.js';
export type { Migration, MigrationRegistry, RawDocument } from './migrations.js';

export type {
  AnimationType,
  AssetRef,
  CameraSettings,
  ColorMap,
  ContentIndex,
  ContentRef,
  DirectionalLight,
  EasingFunction,
  Hotspot,
  Keyframe,
  LayoutRect,
  LightingSettings,
  Node,
  NodeType,
  Page,
  PointLight,
  Scene3D,
  SiteDocument,
  SpacingMap,
  StyleRefs,
  ThemeTokens,
  Timeline,
  TypographySpec,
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
 * Returns the direct children of a node/page, ordered by `order`.
 */
export function getChildren(doc: SiteDocument, parentId: string): Node[] {
  return Object.values(doc.nodes)
    .filter((node) => node.parentId === parentId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/**
 * Returns the set of IDs for every descendant of a node/page (excluding itself).
 */
export function getDescendantIds(doc: SiteDocument, parentId: string): Set<string> {
  const ids = new Set<string>();
  const stack: string[] = [parentId];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const child of getChildren(doc, current)) {
      if (!ids.has(child.id)) {
        ids.add(child.id);
        stack.push(child.id);
      }
    }
  }
  return ids;
}

/**
 * Returns the top-level nodes for a given page: nodes whose `parentId` either
 * points at the page or is not another node in the graph.
 */
export function getRootNodesForPage(doc: SiteDocument, pageId: string): Node[] {
  const nodeIds = new Set(Object.keys(doc.nodes));
  return Object.values(doc.nodes)
    .filter(
      (node) =>
        node.parentId === pageId || node.parentId === null || !nodeIds.has(node.parentId ?? ''),
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/**
 * Adds a node to a document under a parent (typically a page). Returns the new
 * document and the created node.
 */
export function addNodeToParent(
  doc: SiteDocument,
  parentId: string,
  type: NodeType,
  properties: Record<string, unknown> = {},
): { document: SiteDocument; node: Node } {
  const id = `${type}-${Math.random().toString(36).slice(2, 8)}`;
  // Order is the position among the parent's siblings, not the document-wide node count.
  const order = getChildren(doc, parentId).length;
  const node = createNode(id, type, parentId, order, properties);
  return {
    document: { ...doc, nodes: { ...doc.nodes, [id]: node } },
    node,
  };
}

/**
 * Removes a node and all of its descendants, returning an updated document.
 */
export function removeNodeWithDescendants(doc: SiteDocument, id: string): SiteDocument {
  const ids = getDescendantIds(doc, id);
  ids.add(id);
  const nodes = Object.fromEntries(
    Object.entries(doc.nodes).filter(([nodeId]) => !ids.has(nodeId)),
  );
  return { ...doc, nodes };
}

// =============================================================================
// Document Construction & Validation
// =============================================================================

/**
 * Creates a SiteDocument from raw data and validates it against the schema.
 */
export function createAndValidateDocument(data: unknown): SiteDocument | null {
  try {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }

    const document = data as Partial<SiteDocument>;
    if (
      document.schemaVersion !== SCHEMA_VERSION ||
      !document.tokens ||
      !document.pages ||
      !document.nodes ||
      !document.animations
    ) {
      return null;
    }

    const result: SiteDocument = {
      schemaVersion: document.schemaVersion,
      tokens: document.tokens,
      pages: document.pages,
      nodes: document.nodes,
      animations: document.animations,
      scenes: document.scenes ?? {},
      assets: document.assets ?? {},
      ...(document.content === undefined ? {} : { content: document.content }),
    };

    if (!validateSchema(result)) {
      return null;
    }

    return result;
  } catch (error) {
    console.error('Error creating document:', error);
    return null;
  }
}

/**
 * Validates a SiteDocument against the schema.
 */
export function validateDocument(doc: unknown): boolean {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return false;
  }

  if (!validateSchema(doc as SiteDocument)) {
    return false;
  }

  // Ensure required properties are present.
  const docObj = doc as SiteDocument;
  if (!docObj.tokens || typeof docObj.tokens !== 'object') {
    return false;
  }

  if (
    !('colors' in docObj.tokens) ||
    !('spacing' in docObj.tokens) ||
    !('typography' in docObj.tokens)
  ) {
    return false;
  }

  return true;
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
