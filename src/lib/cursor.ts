/**
 * Opaque pagination cursors. Clients must treat them as black boxes; encoding
 * the position keeps us free to change the underlying sort key later.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): string | undefined {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      'id' in decoded &&
      typeof decoded.id === 'string' &&
      UUID_PATTERN.test(decoded.id)
    ) {
      return decoded.id;
    }
  } catch {
    // Malformed base64 or JSON: fall through to "invalid".
  }
  return undefined;
}

/**
 * Builds a page from a result fetched with `limit + 1` rows: the extra row
 * only signals that another page exists and is not returned.
 */
export function toPage<T, R>(
  rows: readonly T[],
  limit: number,
  idOf: (row: T) => string,
  map: (row: T) => R,
): { data: R[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    data: pageRows.map(map),
    nextCursor: hasMore && last !== undefined ? encodeCursor(idOf(last)) : null,
  };
}
