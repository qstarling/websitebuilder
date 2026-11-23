/**
 * @fileoverview Core document model for the portfolio blog builder platform.
 *
 * This module provides the SiteDocument type and related utilities for managing
 * blog content, pages, nodes, animations, 3D scenes, and assets in a normalized,
 * flat-map structure that serves as the single source of truth across all toolchains.
 *
 * The TypeScript types below are the authoritative runtime model. The JSON
 * schemas in `schema/` mirror these definitions so the same shape is used by the
 * editor, the publisher API, and the live website.
 */

import { validateSchema } from './schema-validators';

// =============================================================================
// Design Tokens
// =============================================================================

/** Design tokens referencing color, spacing, and other styling values. */
export interface ThemeTokens {
  colors: ColorMap;
  spacing: SpacingMap;
  typography: TypographySpec;
}

/** Named color palette with semantic names. */
export interface ColorMap {
  primary: string;
  secondary: string;
  background: string;
  surface: string;
  textPrimary?: string;
  textSecondary?: string;
  border?: string;
  success?: string;
  error?: string;
  warning?: string;
  [key: string]: string;
}

/** Consistent spacing scale in pixels. */
export interface SpacingMap {
  xs: number;
  sm: number;
  md: number;
  lg: number;
  xl: number;
  xxl: number;
  [key: string]: number;
}

/** Font families and sizing system. */
export interface TypographySpec {
  fontFamily: {
    sans: string;
    serif: string;
    mono: string;
  };
  fontSize: {
    xs: number;
    sm: number;
    md: number;
    lg: number;
    xl: number;
  };
  fontWeight: {
    regular: number;
    medium: number;
    bold: number;
  };
  lineHeight: {
    tight: number;
    normal: number;
    relaxed: number;
  };
}

// =============================================================================
// Pages
// =============================================================================

/** Page-level metadata and routing information. */
export interface Page {
  id: string;
  route: string;
  title: string;
  description?: string;
  layout?: string;
  [key: string]: unknown;
}

// =============================================================================
// Nodes
// =============================================================================

/**
 * Supported node kinds. Content-oriented types (heading, text, image) coexist
 * with structural types (root, frame, section, container, component) and the
 * interaction-heavy types required by the vector editor (`vector`) and 3D layer
 * (`model3d`, `button`, `interactive`).
 */
export type NodeType =
  | 'root'
  | 'frame'
  | 'section'
  | 'container'
  | 'text'
  | 'heading'
  | 'image'
  | 'button'
  | 'vector'
  | 'model3d'
  | 'component'
  | 'interactive';

/**
 * Responsive geometry for a node at a specific viewport breakpoint. Breakpoints
 * use a mobile-first convention: `base`, `sm`, `md`, `lg`, `xl`.
 */
export interface LayoutRect {
  breakpoint: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Token references or raw CSS values applied to a node. Keys are CSS property
 * names (or semantic names) and values reference a design token (e.g. `primary`,
 * `md`) or a literal value (e.g. `16` or `#fff`).
 */
export type StyleRefs = Record<string, string | number>;

export type VectorShapeType = 'path' | 'rect' | 'ellipse' | 'polygon' | 'line';

/**
 * A primitive shape produced by the vector editor. Shapes are stored on a
 * `vector` node via `properties.shapes`.
 */
export interface VectorShape {
  id: string;
  type: VectorShapeType;
  /** SVG path data for `path` shapes. */
  d?: string;
  /** Vertex list for `line` / `polygon` shapes (and fallback for `path`). */
  points?: Array<[number, number]>;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rx?: number;
  ry?: number;
  cx?: number;
  cy?: number;
  radius?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
}

/** Node in the flat-map document structure. */
export interface Node {
  id: string;
  type: NodeType;
  /** Reference to the parent page or node ID, or `null` for detached nodes. */
  parentId: string | null;
  /** Sibling ordering within the parent. */
  order?: number;
  /** Responsive geometry keyed by breakpoint name + position/size. */
  layout?: LayoutRect[];
  /** Token references / raw style values applied to this node. */
  style?: StyleRefs;
  /** Free-form, node-type-specific payload (text, label, shapes, hotspot config, etc.). */
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

// =============================================================================
// Animations
// =============================================================================

/** Keyframe-based animation timeline. */
export interface Timeline {
  id: string;
  type: AnimationType;
  keyframes: Keyframe[];
  /** Duration in milliseconds. */
  duration?: number;
  /** Delay in milliseconds before the animation starts. */
  delay?: number;
  easing?: EasingFunction;
  [key: string]: unknown;
}

export type AnimationType = 'fade' | 'slide' | 'scale' | 'rotate' | 'custom';

export interface Keyframe {
  /** Normalized time in the range `0..1`, or a fraction of `duration`. */
  time: number;
  /** CSS-like property -> value map for the frame. */
  properties: Record<string, number | string>;
}

export type EasingFunction =
  | 'linear'
  | 'ease-in'
  | 'ease-out'
  | 'ease-in-out'
  | string;

// =============================================================================
// 3D Scenes & Interaction
// =============================================================================

/** 3D scene configuration with hotspots, lighting, and keyboard controls. */
export interface Scene3D {
  id: string;
  modelUrl: string;
  camera: CameraSettings;
  hotspots?: Hotspot[];
  lighting?: LightingSettings;
  /** Maps a keyboard `event.code` (e.g. `KeyW`, `Space`) to an action name. */
  keybindings?: Record<string, string>;
  [key: string]: unknown;
}

export interface CameraSettings {
  type: 'perspective' | 'orthographic';
  /** Vertical field of view in degrees (perspective cameras). */
  fov?: number;
  position?: [number, number, number];
  target?: [number, number, number];
  up?: [number, number, number];
}

export interface Hotspot {
  id: string;
  /** 3D anchor point on the model surface. */
  position: [number, number, number];
  label: string;
  type: 'button' | 'link' | 'info' | 'navigation';
  url?: string;
  action?: Record<string, unknown>;
}

export interface LightingSettings {
  /** Global ambient light intensity. */
  ambient?: number;
  directional?: DirectionalLight;
  pointLights?: PointLight[];
}

export interface DirectionalLight {
  intensity: number;
  position: [number, number, number];
  direction: [number, number, number];
}

export interface PointLight {
  id: string;
  intensity: number;
  position: [number, number, number];
}

// =============================================================================
// Assets
// =============================================================================

/** Reference to an asset stored in the asset pipeline. */
export interface AssetRef {
  id: string;
  type: 'image' | 'model' | 'font' | 'audio' | 'video';
  url: string;
  /** Content hash used for cache busting and asset identity. */
  hash?: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
}

// =============================================================================
// Content
// =============================================================================

/** Index for separately stored MDX content. */
export interface ContentIndex {
  posts: ContentRef[];
  projects: ContentRef[];
}

export interface ContentRef {
  id: string;
  route: string;
  title: string;
  excerpt?: string | null;
  tags?: string[];
  publishedAt?: string | null;
}

// =============================================================================
// SiteDocument
// =============================================================================

/** Schema version for the site document format. */
export const SCHEMA_VERSION = 3 as const;

/**
 * The normalized, flat-map document model used across all toolchains.
 * This is the single source of truth for state.
 */
export interface SiteDocument {
  /** Version of the site document format. */
  schemaVersion: number;

  /** Design tokens referencing color, spacing, and other styling values. */
  tokens: ThemeTokens;

  /** Record of page-level metadata and routing information. */
  pages: Record<string, Page>;

  /** Flat map of all nodes. Parent-child relationships are tracked via IDs. */
  nodes: Record<string, Node>;

  /** Timeline definitions for keyframe-based animations. */
  animations: Record<string, Timeline>;

  /** 3D scene configurations with hotspots, lighting, and camera settings. */
  scenes: Record<string, Scene3D>;

  /** Asset references (images, models, fonts, audio, video). */
  assets: Record<string, AssetRef>;

  /** Optional index for separately stored MDX content. */
  content?: ContentIndex;
}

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
): { document: SiteDocument; node: Node } {
  const id = `${type}-${Math.random().toString(36).slice(2, 8)}`;
  const order = getChildren(doc, parentId).length;
  const node = createNode(id, type, parentId, order);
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

/**
 * Creates a document with custom tokens.
 */
export function createWithTokens(tokens: Partial<ThemeTokens>): SiteDocument {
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
 * Migrates a document to the current schema version.
 *
 * This package currently supports only version 3. Older migrations should be
 * added here as the format evolves rather than silently accepting unknown data.
 */
export function migrateDocument(data: unknown): SiteDocument | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }

  const candidate = data as { schemaVersion?: unknown };
  if (candidate.schemaVersion !== SCHEMA_VERSION) {
    return null;
  }

  return createAndValidateDocument(data);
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

// =============================================================================
// Exports
// =============================================================================

export { SCHEMA_VERSION };
