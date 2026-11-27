import { type Kysely, sql } from 'kysely';
import type { Entry, EntryInput, Transaction } from '../domain/transaction.js';
import type { Database, EntryRow } from '../db/schema.js';
import { uuidv7 } from '../lib/uuidv7.js';

type Executor = Kysely<Database>;

function toEntry(row: EntryRow): Entry {
  return {
    id: row.id,
    transactionId: row.transactionId,
    accountId: row.accountId,
    currency: row.currency,
    direction: row.direction,
    amount: row.amount,
    postedAt: row.postedAt,
  };
}

export interface NewTransaction {
  readonly id: string;
  readonly description: string;
  readonly reversesTransactionId: string | null;
  readonly entries: readonly EntryInput[];
}

/**
 * Inserts a transaction header and its entries. Must run inside a database
 * transaction: the deferred balance trigger validates the set at COMMIT.
 */
export async function insertTransaction(
  db: Executor,
  transaction: NewTransaction,
): Promise<Transaction> {
  const header = await db
    .insertInto('transactions')
    .values({
      id: transaction.id,
      description: transaction.description,
      reversesTransactionId: transaction.reversesTransactionId,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  const rows = await db
    .insertInto('entries')
    .values(
      transaction.entries.map((entry) => ({
        id: uuidv7(),
        transactionId: header.id,
        accountId: entry.accountId,
        currency: entry.currency,
        direction: entry.direction,
        amount: entry.amount,
        postedAt: header.postedAt,
      })),
    )
    .returningAll()
    .execute();

  return {
    id: header.id,
    description: header.description,
    reversesTransactionId: header.reversesTransactionId,
    postedAt: header.postedAt,
    entries: rows.sort((a, b) => (a.id < b.id ? -1 : 1)).map(toEntry),
  };
}

export async function findTransactionById(
  db: Executor,
  id: string,
): Promise<Transaction | undefined> {
  const header = await db
    .selectFrom('transactions')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!header) {
    return undefined;
  }
  const entries = await db
    .selectFrom('entries')
    .selectAll()
    .where('transactionId', '=', id)
    .orderBy('id', 'asc')
    .execute();
  return { ...header, entries: entries.map(toEntry) };
}

export async function findReversalId(db: Executor, transactionId: string): Promise<string | null> {
  const row = await db
    .selectFrom('transactions')
    .select('id')
    .where('reversesTransactionId', '=', transactionId)
    .executeTakeFirst();
  return row?.id ?? null;
}

/** Newest first; `beforeId` is the last id of the previous page. */
export async function listEntriesForAccount(
  db: Executor,
  accountId: string,
  page: { limit: number; beforeId?: string | undefined },
): Promise<Entry[]> {
  let query = db
    .selectFrom('entries')
    .selectAll()
    .where('accountId', '=', accountId)
    .orderBy('id', 'desc')
    .limit(page.limit);
  if (page.beforeId !== undefined) {
    query = query.where('id', '<', page.beforeId);
  }
  return (await query.execute()).map(toEntry);
}

export interface EntryTotals {
  readonly debits: bigint;
  readonly credits: bigint;
}

/**
 * Aggregates an account's entries, optionally up to and including `asOf`.
 * Sums are returned as text: SUM(bigint) yields NUMERIC, which must not pass
 * through a JS number on its way to bigint.
 */
export async function sumEntriesForAccount(
  db: Executor,
  accountId: string,
  asOf?: Date,
): Promise<EntryTotals> {
  let query = db
    .selectFrom('entries')
    .select([
      sql<string>`coalesce(sum(amount) filter (where direction = 'debit'), 0)::text`.as('debits'),
      sql<string>`coalesce(sum(amount) filter (where direction = 'credit'), 0)::text`.as('credits'),
    ])
    .where('accountId', '=', accountId);
  if (asOf !== undefined) {
    query = query.where('postedAt', '<=', asOf);
  }
  const row = await query.executeTakeFirstOrThrow();
  return { debits: BigInt(row.debits), credits: BigInt(row.credits) };
}
