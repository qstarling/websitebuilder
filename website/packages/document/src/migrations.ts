/**
 * @fileoverview Version-chained document migrations.
 *
 * The current format version comes from `schemaVersion.const` in
 * `website/schema/site-document.schema.json`. When you change the document
 * structure:
 *
 *  1. Bump `schemaVersion.const` in the schema (N -> N+1) and regenerate.
 *  2. Register a migration under the OLD version in `MIGRATIONS`, e.g.
 *     `MIGRATIONS[N] = (doc) => ({ ...doc, <changes that produce version N+1> })`.
 *
 * A saved document of version V is upgraded by running the migrations for
 * V, V+1, ... up to the current version, then validated against the schema.
 * Anything without a complete chain (too old, or from a newer app) is rejected
 * rather than guessed at.
 */

import { isRecord } from './records.js';
import { v8ToV9 } from './scene-migration.js';
import { validateNode, validateVectorShape } from './schema-validators.js';

/** A raw, untrusted document of one specific version. */
export type RawDocument = Record<string, unknown>;

/** Upgrades a document from version N to N+1. Must not rely on the input staying untouched. */
export type Migration = (doc: RawDocument) => RawDocument;

/** Keyed by the version being migrated FROM. */
export type MigrationRegistry = Readonly<Record<number, Migration>>;

/** Version 3 kept posts and projects as references to MDX files stored elsewhere; version 4 stores each one's text in the document as Markdown (`body`, now required). The files were never read by anything, so an item without a body starts empty. */
function v3ToV4(doc: RawDocument): RawDocument {
  const content = doc.content;
  if (!isRecord(content)) return doc;
  const withBody = (items: unknown): unknown =>
    Array.isArray(items)
      ? items.map((item: unknown) => (isRecord(item) && typeof item.body !== 'string' ? { ...item, body: '' } : item))
      : items;
  return { ...doc, content: { ...content, posts: withBody(content.posts), projects: withBody(content.projects) } };
}

/**
 * Version 5 lets an asset list its responsive variants (`width`, `height`, `variants`), as the asset pipeline
 * writes them. Nothing older has those fields, so a version 4 document is already a valid version 5 one; the
 * bump is there so an older editor refuses a document with variants instead of failing to validate it.
 */
function v4ToV5(doc: RawDocument): RawDocument {
  return { ...doc };
}

/**
 * Version 6 adds two optional token groups, `tokens.radii` and `tokens.shadows`. A version 5 document has neither and
 * is already valid; like 4 to 5, the bump makes an older editor refuse a document that uses them. The groups are not
 * filled in here: a document without them renders exactly as before, and the theme editor offers to add them.
 */
function v5ToV6(doc: RawDocument): RawDocument {
  return { ...doc };
}

/**
 * Version 7 lets a node play timelines from `animations` (`Node.animations`, each with a trigger). Nodes allow extra
 * fields, so an older editor would load a version 7 document, drop the animations from the published site without a
 * word, and leave references behind when it deletes a timeline; the bump makes it refuse the document instead. No
 * version 6 node has the field, so the document is already valid.
 */
function v6ToV7(doc: RawDocument): RawDocument {
  return { ...doc };
}

/** The most shapes version 8 allows on one vector node, from `VectorProperties.shapes.maxItems`. */
const MAX_VECTOR_SHAPES = 2000;

/** Whether a vector node whose properties are only `{ [key]: value }` is valid, so the schema decides, not a copy of it. */
const vectorPropertyIsValid = (key: string, value: unknown): boolean =>
  validateNode({ id: 'probe', type: 'vector', parentId: null, properties: { [key]: value } });

/**
 * Version 7 vector properties, as version 8 checks them. The renderer has always skipped a malformed shape and drawn
 * the default viewBox in place of a malformed one, so dropping them here changes nothing that was published.
 */
function vectorPropertiesV8(properties: RawDocument): RawDocument {
  const { viewBox, label, shapes, ...rest } = properties;
  const next: RawDocument = { ...rest };
  if (viewBox !== undefined && vectorPropertyIsValid('viewBox', viewBox)) next.viewBox = viewBox;
  if (label !== undefined && vectorPropertyIsValid('label', label)) next.label = label;
  if (Array.isArray(shapes)) next.shapes = shapes.filter((shape: unknown) => validateVectorShape(shape)).slice(0, MAX_VECTOR_SHAPES);
  return next;
}

/**
 * Version 8 checks the shapes of `vector` nodes (`VectorProperties`): each one against `VectorShape`, which also
 * gains a rotation, a fill rule, line caps and joins, and a name. Version 7 never checked them, so this drops
 * invalid shapes, shapes beyond 2000, an invalid viewBox and a non-string label. Shapes allow no extra fields, so
 * an older editor would drop a rotation on the next save without a word; the bump makes it refuse the document.
 */
function v7ToV8(doc: RawDocument): RawDocument {
  const nodes = doc.nodes;
  if (!isRecord(nodes)) return doc;
  const migrated = Object.fromEntries(
    Object.entries(nodes).map(([id, node]) =>
      isRecord(node) && node.type === 'vector' && isRecord(node.properties)
        ? [id, { ...node, properties: vectorPropertiesV8(node.properties) }]
        : [id, node],
    ),
  );
  return { ...doc, nodes: migrated };
}

/**
 * Version 10 lets a play start from another node (`triggerNodeId`), wait longer (`delay`), run over a node's children
 * in turn (`stagger`) or follow scrolling (`scroll`), and adds the `focus`, `click` and `scroll` triggers. No version 9
 * document uses the new fields or trigger values, so it is already valid; the bump makes an older editor refuse a
 * version 10 document instead of failing to validate an unknown trigger.
 */
function v9ToV10(doc: RawDocument): RawDocument {
  return { ...doc };
}

/**
 * Version 11 adds the site's shared header, footer and navigation (`site`), the `nav` node type, and gives
 * `Page.layout` its meaning: `site` or `bare`. Nothing ever read `Page.layout`, so dropping any other value changes
 * no output. A top-level `site` in a version 10 document was an unknown key, which loading dropped, so it is dropped
 * here too: it must not start showing a header, nor make the document invalid. The bump makes an older editor refuse
 * a document with `site` or a `nav` node, which it would otherwise drop or render as unknown.
 */
function v10ToV11(raw: RawDocument): RawDocument {
  const { site: _site, ...doc } = raw;
  const pages = doc.pages;
  if (!isRecord(pages)) return doc;
  const migrated = Object.fromEntries(
    Object.entries(pages).map(([id, page]) => {
      if (!isRecord(page) || page.layout === undefined || page.layout === 'site' || page.layout === 'bare') return [id, page];
      const { layout: _layout, ...rest } = page;
      return [id, rest];
    }),
  );
  return { ...doc, pages: migrated };
}

/**
 * Version 12 lets a post or project use an image from the document's assets: as its cover (`ContentImage.assetId`,
 * and `decorative`) and in its body (`![alt](asset:<id>)`). It adds the site's description, share image and icon
 * (`site.description`, `site.image`, `site.favicon`) and a page's share image (`Page.image`). No version 11 cover or
 * site has the new fields: both refused unknown ones. A page allowed any extra field, so an `image` there, which
 * nothing read, is dropped: it must not start naming a share image, nor make the document invalid. A version 11 body
 * that already held `![…](asset:…)` showed nothing for it (it was dropped with a warning) and now shows the image;
 * that is the only change in output. The bump makes an older editor refuse a document that uses the new fields.
 */
function v11ToV12(doc: RawDocument): RawDocument {
  const pages = doc.pages;
  if (!isRecord(pages)) return doc;
  const migrated = Object.fromEntries(
    Object.entries(pages).map(([id, page]) => {
      if (!isRecord(page) || !Object.hasOwn(page, 'image')) return [id, page];
      const { image: _image, ...rest } = page;
      return [id, rest];
    }),
  );
  return { ...doc, pages: migrated };
}

/**
 * Version 13 adds the `locked` node type: Markdown encrypted under a key derived from a game line (`LockedProperties`).
 * No version 12 document has one, so it is already valid; the bump makes an older editor refuse a document with a
 * locked block, which it would otherwise render as an unknown container and let be duplicated or edited without
 * re-encrypting.
 */
function v12ToV13(doc: RawDocument): RawDocument {
  return { ...doc };
}

/** Migrations for released formats, keyed by the version they upgrade from. Version 3 is the oldest supported. */
export const MIGRATIONS: MigrationRegistry = {
  3: v3ToV4,
  4: v4ToV5,
  5: v5ToV6,
  6: v6ToV7,
  7: v7ToV8,
  8: v8ToV9,
  9: v9ToV10,
  10: v10ToV11,
  11: v11ToV12,
  12: v12ToV13,
};

/**
 * Upgrades `data` to `target`. Returns `null` when `data` is not an object, has
 * no integer `schemaVersion`, is newer than `target`, is missing a step in the
 * chain, or a migration throws. The input is never mutated.
 */
export function runMigrations(
  data: unknown,
  target: number,
  registry: MigrationRegistry = MIGRATIONS,
): RawDocument | null {
  if (!isRecord(data)) return null;

  let version = data.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  if (version > target) return null;

  let current: RawDocument = structuredClone(data);
  try {
    while (version < target) {
      const migrate = registry[version];
      if (!migrate) return null;
      const next = migrate(current);
      if (!isRecord(next)) return null;
      version += 1;
      // The runner owns the version so a migration can't forget (or skip) it.
      current = { ...next, schemaVersion: version };
    }
  } catch {
    return null;
  }
  return current;
}
