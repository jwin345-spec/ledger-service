import { describe, expect, it } from 'vitest';
import {
  type Account,
  type AccountType,
  balanceEffect,
  balanceFromTotals,
  normalSide,
} from '../../src/domain/account.js';
import {
  AccountNotFoundError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidTransactionError,
  ReversalNotReversibleError,
  UnbalancedTransactionError,
} from '../../src/domain/errors.js';
import {
  type EntryInput,
  type Transaction,
  assertBalanced,
  planPosting,
  reversalEntries,
} from '../../src/domain/transaction.js';
import { MAX_MINOR_UNITS } from '../../src/domain/money.js';

function account(id: string, type: AccountType, overrides: Partial<Account> = {}): Account {
  return {
    id,
    name: id,
    type,
    currency: 'EUR',
    allowNegativeBalance: false,
    balance: 0n,
    version: 0,
    createdAt: new Date(0),
    ...overrides,
  };
}

function entry(
  accountId: string,
  direction: 'debit' | 'credit',
  amount: bigint,
  currency = 'EUR',
): EntryInput {
  return { accountId, direction, amount, currency };
}

describe('normal balances', () => {
  it.each([
    ['asset', 'debit'],
    ['expense', 'debit'],
    ['liability', 'credit'],
    ['equity', 'credit'],
    ['revenue', 'credit'],
  ] as const)('%s accounts are %s-normal', (type, side) => {
    expect(normalSide(type)).toBe(side);
  });

  it('increases a balance on its normal side and decreases it on the other', () => {
    expect(balanceEffect('asset', 'debit', 5n)).toBe(5n);
    expect(balanceEffect('asset', 'credit', 5n)).toBe(-5n);
    expect(balanceEffect('liability', 'credit', 5n)).toBe(5n);
    expect(balanceEffect('liability', 'debit', 5n)).toBe(-5n);
  });

  it('derives balances from debit and credit totals', () => {
    expect(balanceFromTotals('asset', 100n, 30n)).toBe(70n);
    expect(balanceFromTotals('revenue', 100n, 30n)).toBe(-70n);
  });
});

describe('assertBalanced', () => {
  it('accepts debits equal to credits', () => {
    expect(() =>
      assertBalanced([entry('a', 'debit', 100n), entry('b', 'credit', 100n)]),
    ).not.toThrow();
  });

  it('accepts multi-leg transactions that balance in aggregate', () => {
    expect(() =>
      assertBalanced([
        entry('a', 'debit', 100n),
        entry('b', 'credit', 60n),
        entry('c', 'credit', 40n),
      ]),
    ).not.toThrow();
  });

  it('rejects fewer than two entries', () => {
    expect(() => assertBalanced([entry('a', 'debit', 1n)])).toThrow(InvalidTransactionError);
    expect(() => assertBalanced([])).toThrow(InvalidTransactionError);
  });

  it('rejects zero and negative amounts', () => {
    expect(() => assertBalanced([entry('a', 'debit', 0n), entry('b', 'credit', 0n)])).toThrow(
      InvalidTransactionError,
    );
    expect(() => assertBalanced([entry('a', 'debit', -5n), entry('b', 'credit', -5n)])).toThrow(
      InvalidTransactionError,
    );
  });

  it('rejects unbalanced transactions and reports the totals', () => {
    const attempt = () => assertBalanced([entry('a', 'debit', 100n), entry('b', 'credit', 99n)]);
    expect(attempt).toThrow(UnbalancedTransactionError);
    expect(attempt).toThrow(/Debits \(100\) and credits \(99\)/);
  });

  it('balances each currency independently', () => {
    // 100 EUR debit vs 100 USD credit sums to zero numerically but is not balanced.
    expect(() =>
      assertBalanced([entry('a', 'debit', 100n, 'EUR'), entry('b', 'credit', 100n, 'USD')]),
    ).toThrow(UnbalancedTransactionError);

    expect(() =>
      assertBalanced([
        entry('eur-cash', 'credit', 100n, 'EUR'),
        entry('eur-clearing', 'debit', 100n, 'EUR'),
        entry('usd-clearing', 'credit', 108n, 'USD'),
        entry('usd-cash', 'debit', 108n, 'USD'),
      ]),
    ).not.toThrow();
  });

  it('handles amounts beyond Number.MAX_SAFE_INTEGER exactly', () => {
    const big = 2n ** 62n;
    expect(() =>
      assertBalanced([entry('a', 'debit', big), entry('b', 'credit', big - 1n)]),
    ).toThrow(UnbalancedTransactionError);
  });
});

describe('planPosting', () => {
  const cash = account('cash', 'asset', { allowNegativeBalance: true });
  const wallet = account('wallet', 'liability', { balance: 500n, version: 3 });
  const accounts = new Map([cash, wallet].map((a) => [a.id, a]));

  it('computes new balances and carries the version for optimistic locking', () => {
    const changes = planPosting(
      [entry('wallet', 'debit', 200n), entry('cash', 'credit', 200n)],
      accounts,
    );
    expect(changes).toEqual([
      { accountId: 'cash', expectedVersion: 0, previousBalance: 0n, newBalance: -200n },
      { accountId: 'wallet', expectedVersion: 3, previousBalance: 500n, newBalance: 300n },
    ]);
  });

  it('returns changes sorted by account id for deterministic lock ordering', () => {
    const changes = planPosting(
      [entry('wallet', 'debit', 1n), entry('cash', 'credit', 1n)],
      accounts,
    );
    expect(changes.map((c) => c.accountId)).toEqual(['cash', 'wallet']);
  });

  it('rejects postings that overdraw a non-overdraftable account', () => {
    expect(() =>
      planPosting([entry('wallet', 'debit', 501n), entry('cash', 'credit', 501n)], accounts),
    ).toThrow(InsufficientFundsError);
  });

  it('allows draining an account to exactly zero', () => {
    const changes = planPosting(
      [entry('wallet', 'debit', 500n), entry('cash', 'credit', 500n)],
      accounts,
    );
    expect(changes.find((c) => c.accountId === 'wallet')?.newBalance).toBe(0n);
  });

  it('nets multiple entries against the same account before checking funds', () => {
    const changes = planPosting(
      [
        entry('wallet', 'debit', 700n),
        entry('wallet', 'credit', 300n),
        entry('cash', 'credit', 400n),
      ],
      accounts,
    );
    expect(changes.find((c) => c.accountId === 'wallet')?.newBalance).toBe(100n);
  });

  it('skips accounts whose net change is zero', () => {
    const changes = planPosting(
      [entry('wallet', 'debit', 10n), entry('wallet', 'credit', 10n)],
      accounts,
    );
    expect(changes).toEqual([]);
  });

  it('rejects postings that would overflow a BIGINT balance', () => {
    const rich = account('rich', 'asset', { balance: MAX_MINOR_UNITS });
    const source = account('source', 'equity', { allowNegativeBalance: true });
    const big = new Map([rich, source].map((a) => [a.id, a]));
    expect(() =>
      planPosting([entry('rich', 'debit', 1n), entry('source', 'credit', 1n)], big),
    ).toThrow(/overflow/);
  });

  it('rejects unknown accounts', () => {
    expect(() =>
      planPosting([entry('missing', 'debit', 1n), entry('cash', 'credit', 1n)], accounts),
    ).toThrow(AccountNotFoundError);
  });

  it('rejects entries whose currency differs from the account currency', () => {
    expect(() =>
      planPosting(
        [entry('wallet', 'debit', 1n, 'USD'), entry('cash', 'credit', 1n, 'USD')],
        accounts,
      ),
    ).toThrow(CurrencyMismatchError);
  });
});

describe('reversalEntries', () => {
  const original: Transaction = {
    id: 'tx-1',
    description: 'payment',
    reversesTransactionId: null,
    postedAt: new Date(0),
    entries: [
      { id: 'e1', transactionId: 'tx-1', postedAt: new Date(0), ...entry('a', 'debit', 10n) },
      { id: 'e2', transactionId: 'tx-1', postedAt: new Date(0), ...entry('b', 'credit', 10n) },
    ],
  };

  it('mirrors every entry', () => {
    expect(reversalEntries(original)).toEqual([
      entry('a', 'credit', 10n),
      entry('b', 'debit', 10n),
    ]);
  });

  it('produces a balanced transaction', () => {
    expect(() => assertBalanced(reversalEntries(original))).not.toThrow();
  });

  it('refuses to reverse a reversal', () => {
    expect(() => reversalEntries({ ...original, reversesTransactionId: 'tx-0' })).toThrow(
      ReversalNotReversibleError,
    );
  });
});
