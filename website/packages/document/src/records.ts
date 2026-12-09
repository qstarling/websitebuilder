/** Checks for untrusted data: a document read from a file, a server or an older version. */

/** Whether `value` is a plain object (not null and not an array), so its fields can be read. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own property lookup, so ids like "__proto__" or "constructor" never reach the prototype chain. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
