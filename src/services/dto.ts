import type { Account, AccountType, Direction } from '../domain/account.js';
import type { Entry, Transaction } from '../domain/transaction.js';

/**
 * JSON-ready representations returned by the service layer. Amounts are
 * decimal strings of minor units and timestamps are ISO-8601 strings, so the
 * values survive JSON round trips (and storage as idempotent replays)
 * without precision loss.
 */

export interface AccountDto {
  id: string;
  name: string;
  type: AccountType;
  currency: string;
  allowNegativeBalance: boolean;
  balance: string;
  createdAt: string;
}

export interface EntryDto {
  id: string;
  transactionId: string;
  accountId: string;
  direction: Direction;
  amount: string;
  currency: string;
  postedAt: string;
}

export interface TransactionEntryDto {
  id: string;
  accountId: string;
  direction: Direction;
  amount: string;
  currency: string;
}

export interface TransactionDto {
  id: string;
  description: string;
  postedAt: string;
  reversesTransactionId: string | null;
  reversedByTransactionId: string | null;
  entries: TransactionEntryDto[];
}

export interface BalanceDto {
  accountId: string;
  currency: string;
  balance: string;
  asOf: string | null;
}

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

export function toAccountDto(account: Account): AccountDto {
  return {
    id: account.id,
    name: account.name,
    type: account.type,
    currency: account.currency,
    allowNegativeBalance: account.allowNegativeBalance,
    balance: account.balance.toString(),
    createdAt: account.createdAt.toISOString(),
  };
}

export function toEntryDto(entry: Entry): EntryDto {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    accountId: entry.accountId,
    direction: entry.direction,
    amount: entry.amount.toString(),
    currency: entry.currency,
    postedAt: entry.postedAt.toISOString(),
  };
}

export function toTransactionDto(
  transaction: Transaction,
  reversedByTransactionId: string | null,
): TransactionDto {
  return {
    id: transaction.id,
    description: transaction.description,
    postedAt: transaction.postedAt.toISOString(),
    reversesTransactionId: transaction.reversesTransactionId,
    reversedByTransactionId,
    entries: transaction.entries.map((entry) => ({
      id: entry.id,
      accountId: entry.accountId,
      direction: entry.direction,
      amount: entry.amount.toString(),
      currency: entry.currency,
    })),
  };
}
