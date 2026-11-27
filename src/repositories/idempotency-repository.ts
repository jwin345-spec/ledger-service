import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

type Executor = Kysely<Database>;

export interface StoredResponse {
  readonly requestHash: string;
  readonly status: number;
  readonly body: unknown;
}

export async function findIdempotencyKey(
  db: Executor,
  key: string,
): Promise<StoredResponse | undefined> {
  const row = await db
    .selectFrom('idempotencyKeys')
    .select(['requestHash', 'responseStatus', 'responseBody'])
    .where('key', '=', key)
    .executeTakeFirst();
  return (
    row && { requestHash: row.requestHash, status: row.responseStatus, body: row.responseBody }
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
