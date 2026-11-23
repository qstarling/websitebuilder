/** Id generation shared by nodes, pages and content items. */

/**
 * Returns an id of the form `<prefix>-<6 random base-36 characters>` for which
 * `isTaken` is false. Draws again on a collision, so an existing node or page is
 * never overwritten.
 */
export function createUniqueId(prefix: string, isTaken: (id: string) => boolean): string {
  for (;;) {
    let suffix = '';
    while (suffix.length < 6) suffix += Math.random().toString(36).slice(2);
    const id = `${prefix}-${suffix.slice(0, 6)}`;
    if (!isTaken(id)) return id;
  }
}
