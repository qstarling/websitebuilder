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

/**
 * Migrations for released formats. Empty because version 3 is the first
 * supported format; add `MIGRATIONS[3]` when the schema moves to version 4.
 */
export const MIGRATIONS: MigrationRegistry = {};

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
