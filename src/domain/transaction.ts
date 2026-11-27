import { type Account, type Direction, balanceEffect } from './account.js';
import {
  AccountNotFoundError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidTransactionError,
  ReversalNotReversibleError,
  UnbalancedTransactionError,
} from './errors.js';
import { type Currency, MAX_MINOR_UNITS } from './money.js';

export interface EntryInput {
  readonly accountId: string;
  readonly direction: Direction;
  readonly amount: bigint;
  readonly currency: Currency;
}

export interface Entry extends EntryInput {
  readonly id: string;
  readonly transactionId: string;
  readonly postedAt: Date;
}

export interface Transaction {
  readonly id: string;
  readonly description: string;
  readonly reversesTransactionId: string | null;
  readonly postedAt: Date;
  readonly entries: readonly Entry[];
}

export interface BalanceChange {
  readonly accountId: string;
  readonly expectedVersion: number;
  readonly previousBalance: bigint;
  readonly newBalance: bigint;
}

export const MIN_ENTRIES = 2;

/**
 * Verifies the double-entry invariant: at least two entries, every amount
 * strictly positive, and for each currency the sum of debits equals the sum
 * of credits. Mixed-currency transactions are allowed (e.g. an FX conversion
 * through per-currency clearing accounts) as long as each currency balances
 * independently.
 */
export function assertBalanced(entries: readonly EntryInput[]): void {
  if (entries.length < MIN_ENTRIES) {
    throw new InvalidTransactionError(
      `A transaction requires at least ${MIN_ENTRIES} entries, got ${entries.length}`,
    );
  }

  const totals = new Map<Currency, { debits: bigint; credits: bigint }>();
  for (const entry of entries) {
    if (entry.amount <= 0n || entry.amount > MAX_MINOR_UNITS) {
      throw new InvalidTransactionError('Entry amounts must be positive BIGINT minor units', {
        accountId: entry.accountId,
        amount: entry.amount.toString(),
      });
    }
    const total = totals.get(entry.currency) ?? { debits: 0n, credits: 0n };
    if (entry.direction === 'debit') {
      total.debits += entry.amount;
    } else {
      total.credits += entry.amount;
    }
    totals.set(entry.currency, total);
  }

  for (const [currency, { debits, credits }] of totals) {
    if (debits !== credits) {
      throw new UnbalancedTransactionError(currency, debits, credits);
    }
  }
}

/**
 * Validates a set of entries against the current state of the accounts they
 * touch and computes the resulting balance changes. Pure: no I/O, so the same
 * rules are unit-testable and reused for both new postings and reversals.
 *
 * Changes are returned sorted by account id so that callers acquire row locks
 * in a globally consistent order, which keeps deadlocks out of the picture.
 */
export function planPosting(
  entries: readonly EntryInput[],
  accounts: ReadonlyMap<string, Account>,
): BalanceChange[] {
  assertBalanced(entries);

  const deltas = new Map<string, bigint>();
  for (const entry of entries) {
    const account = accounts.get(entry.accountId);
    if (!account) {
      throw new AccountNotFoundError(entry.accountId);
    }
    if (account.currency !== entry.currency) {
      throw new CurrencyMismatchError(account.id, account.currency, entry.currency);
    }
    const delta = balanceEffect(account.type, entry.direction, entry.amount);
    deltas.set(account.id, (deltas.get(account.id) ?? 0n) + delta);
  }

  const changes: BalanceChange[] = [];
  for (const [accountId, delta] of deltas) {
    if (delta === 0n) {
      continue;
    }
    const account = accounts.get(accountId) as Account;
    const newBalance = account.balance + delta;
    if (newBalance < 0n && !account.allowNegativeBalance) {
      throw new InsufficientFundsError(account.id, account.balance, newBalance);
    }
    if (newBalance > MAX_MINOR_UNITS || newBalance < -MAX_MINOR_UNITS) {
      throw new InvalidTransactionError('Posting would overflow the account balance', {
        accountId: account.id,
      });
    }
    changes.push({
      accountId,
      expectedVersion: account.version,
      previousBalance: account.balance,
      newBalance,
    });
  }

  return changes.sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
  );
}

/**
 * Entries are immutable, so corrections are made by posting the mirror image
 * of the original transaction: every debit becomes a credit and vice versa.
 */
export function reversalEntries(original: Transaction): EntryInput[] {
  if (original.reversesTransactionId !== null) {
    throw new ReversalNotReversibleError(original.id);
  }
  return original.entries.map((entry) => ({
    accountId: entry.accountId,
    currency: entry.currency,
    amount: entry.amount,
    direction: entry.direction === 'debit' ? 'credit' : 'debit',
  }));
}
