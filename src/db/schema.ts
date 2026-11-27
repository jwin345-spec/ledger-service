import type { ColumnType, Generated, Insertable, Selectable } from 'kysely';
import type { AccountType, Direction } from '../domain/account.js';

/**
 * Kysely table definitions. Column names are camelCase here and snake_case in
 * SQL; the CamelCasePlugin translates between them. These types must stay in
 * sync with migrations/*.sql.
 */

type CreatedAt = ColumnType<Date, Date | undefined, never>;

export interface AccountsTable {
  id: string;
  name: string;
  type: AccountType;
  currency: string;
  allowNegativeBalance: boolean;
  balance: Generated<bigint>;
  version: Generated<number>;
  createdAt: CreatedAt;
}

export interface TransactionsTable {
  id: string;
  description: string;
  reversesTransactionId: string | null;
  postedAt: CreatedAt;
}

export interface EntriesTable {
  id: string;
  transactionId: string;
  accountId: string;
  currency: string;
  direction: Direction;
  amount: bigint;
  postedAt: ColumnType<Date, Date, never>;
}

export interface IdempotencyKeysTable {
  key: string;
  requestHash: string;
  responseStatus: number;
  /** Written as a JSON string, read back as parsed JSON. */
  responseBody: ColumnType<unknown, string, never>;
  createdAt: CreatedAt;
}

export interface Database {
  accounts: AccountsTable;
  transactions: TransactionsTable;
  entries: EntriesTable;
  idempotencyKeys: IdempotencyKeysTable;
}

export type AccountRow = Selectable<AccountsTable>;
export type NewAccountRow = Insertable<AccountsTable>;
export type TransactionRow = Selectable<TransactionsTable>;
export type EntryRow = Selectable<EntriesTable>;
export type NewEntryRow = Insertable<EntriesTable>;
export type IdempotencyKeyRow = Selectable<IdempotencyKeysTable>;
