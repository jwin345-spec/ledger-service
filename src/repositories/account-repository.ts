import type { Kysely } from 'kysely';
import type { Account, AccountType } from '../domain/account.js';
import type { BalanceChange } from '../domain/transaction.js';
import { OptimisticLockError } from '../db/serializable.js';
import type { AccountRow, Database } from '../db/schema.js';

type Executor = Kysely<Database>;

export interface NewAccount {
  readonly id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly allowNegativeBalance: boolean;
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    currency: row.currency,
    allowNegativeBalance: row.allowNegativeBalance,
    balance: row.balance,
    version: row.version,
    createdAt: row.createdAt,
  };
}

export async function insertAccount(db: Executor, account: NewAccount): Promise<Account> {
  const row = await db
    .insertInto('accounts')
    .values(account)
    .returningAll()
    .executeTakeFirstOrThrow();
  return toAccount(row);
}

export async function findAccountById(db: Executor, id: string): Promise<Account | undefined> {
  const row = await db.selectFrom('accounts').selectAll().where('id', '=', id).executeTakeFirst();
  return row && toAccount(row);
}

export async function findAccountsByIds(
  db: Executor,
  ids: readonly string[],
): Promise<Map<string, Account>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom('accounts')
    .selectAll()
    .where('id', 'in', [...new Set(ids)])
    .execute();
  return new Map(rows.map((row) => [row.id, toAccount(row)]));
}

export async function listAccounts(
  db: Executor,
  page: { limit: number; afterId?: string | undefined },
): Promise<Account[]> {
  let query = db.selectFrom('accounts').selectAll().orderBy('id', 'asc').limit(page.limit);
  if (page.afterId !== undefined) {
    query = query.where('id', '>', page.afterId);
  }
  return (await query.execute()).map(toAccount);
}

/**
 * Applies precomputed balance changes using optimistic concurrency control:
 * each UPDATE only matches if the row still carries the version we read.
 * Under SERIALIZABLE this is belt-and-braces; it also keeps the repository
 * correct if it is ever called under a weaker isolation level.
 */
export async function applyBalanceChanges(
  db: Executor,
  changes: readonly BalanceChange[],
): Promise<void> {
  for (const change of changes) {
    const result = await db
      .updateTable('accounts')
      .set((eb) => ({ balance: change.newBalance, version: eb('version', '+', 1) }))
      .where('id', '=', change.accountId)
      .where('version', '=', change.expectedVersion)
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) {
      throw new OptimisticLockError(change.accountId);
    }
  }
}
