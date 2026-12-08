import { type Kysely, sql } from 'kysely';
import type { Database } from '../db/schema.js';

type Executor = Kysely<Database>;

export interface StoredResponse {
  readonly requestHash: string;
  readonly status: number;
  readonly body: unknown;
}

export interface FoundIdempotencyKey extends StoredResponse {
  /** True when the key is older than the TTL and must be treated as unused. */
  readonly expired: boolean;
}

/**
 * Age comparisons use the database clock (`now()`), the same clock that set
 * `created_at`, so application-server clock skew cannot expire keys early.
 * A TTL of 0 means keys never expire.
 */
function olderThan(ttlSeconds: number) {
  return sql<boolean>`created_at < now() - make_interval(secs => ${ttlSeconds})`;
}

export async function findIdempotencyKey(
  db: Executor,
  key: string,
  ttlSeconds = 0,
): Promise<FoundIdempotencyKey | undefined> {
  const row = await db
    .selectFrom('idempotencyKeys')
    .select(['requestHash', 'responseStatus', 'responseBody'])
    .select(
      ttlSeconds > 0 ? olderThan(ttlSeconds).as('expired') : sql<boolean>`false`.as('expired'),
    )
    .where('key', '=', key)
    .executeTakeFirst();
  return (
    row && {
      requestHash: row.requestHash,
      status: row.responseStatus,
      body: row.responseBody,
      expired: row.expired,
    }
  );
}

export async function insertIdempotencyKey(
  db: Executor,
  key: string,
  response: StoredResponse,
): Promise<void> {
  await db
    .insertInto('idempotencyKeys')
    .values({
      key,
      requestHash: response.requestHash,
      responseStatus: response.status,
      responseBody: JSON.stringify(response.body),
    })
    .execute();
}

export async function deleteIdempotencyKey(db: Executor, key: string): Promise<void> {
  await db.deleteFrom('idempotencyKeys').where('key', '=', key).execute();
}

export interface PurgeOptions {
  /** Keys older than this are deleted. Must be positive. */
  readonly ttlSeconds: number;
  /** Rows deleted per statement, so each batch holds its locks only briefly. */
  readonly batchSize?: number;
}

/**
 * Deletes expired idempotency keys, oldest first, in bounded batches until
 * none are left. Each batch is its own statement (autocommit), so a large
 * backlog never turns into one long-running transaction. Returns the number
 * of rows deleted.
 */
export async function purgeExpiredIdempotencyKeys(
  db: Executor,
  options: PurgeOptions,
): Promise<number> {
  if (!(options.ttlSeconds > 0)) {
    throw new RangeError('ttlSeconds must be positive');
  }
  const batchSize = options.batchSize ?? 1_000;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }

  let total = 0;
  for (;;) {
    const result = await db
      .deleteFrom('idempotencyKeys')
      .where('key', 'in', (qb) =>
        qb
          .selectFrom('idempotencyKeys')
          .select('key')
          .where(olderThan(options.ttlSeconds))
          .orderBy('createdAt')
          .limit(batchSize),
      )
      .executeTakeFirst();
    const deleted = Number(result.numDeletedRows);
    total += deleted;
    if (deleted < batchSize) {
      return total;
    }
  }
}
