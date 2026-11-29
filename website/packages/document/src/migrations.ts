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

/** Migrations for released formats, keyed by the version they upgrade from. Version 3 is the oldest supported. */
export const MIGRATIONS: MigrationRegistry = {
  3: v3ToV4,
  4: v4ToV5,
  5: v5ToV6,
  6: v6ToV7,
};

function isRecord(value: unknown): value is RawDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
