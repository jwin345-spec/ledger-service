import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_TYPES, type Account, normalSide } from '../../src/domain/account.js';
import { UnbalancedTransactionError } from '../../src/domain/errors.js';
import { type EntryInput, assertBalanced, planPosting } from '../../src/domain/transaction.js';

const CURRENCIES = ['EUR', 'USD', 'JPY'] as const;

const accountsArb = fc
  .array(
    fc.record({
      type: fc.constantFrom(...ACCOUNT_TYPES),
      currency: fc.constantFrom(...CURRENCIES),
    }),
    { minLength: 2, maxLength: 8 },
  )
  .map((specs) =>
    specs.map((spec, index): Account => ({
      id: `acc-${index}`,
      name: `account ${index}`,
      type: spec.type,
      currency: spec.currency,
      allowNegativeBalance: true,
      balance: 0n,
      version: 0,
      createdAt: new Date(0),
    })),
  );

/**
 * A balanced transaction is generated as a shuffled bag of debit/credit legs
 * where every debit leg has a matching credit leg in the same currency. Legs
 * that share an account are kept, so netting is exercised too.
 */
function transactionArb(accounts: readonly Account[]): fc.Arbitrary<EntryInput[]> {
  const leg = fc
    .record({
      debit: fc.nat({ max: accounts.length - 1 }),
      credit: fc.nat({ max: accounts.length - 1 }),
      // Up to ~1e15 minor units: well beyond 2^53 once summed across legs.
      amount: fc.bigInt({ min: 1n, max: 10n ** 15n }),
    })
    .filter(
      ({ debit, credit }) =>
        (accounts[debit] as Account).currency === (accounts[credit] as Account).currency,
    );

  return fc.array(leg, { minLength: 1, maxLength: 4 }).chain((legs) =>
    fc.shuffledSubarray(
      legs.flatMap(({ debit, credit, amount }) => {
        const debitAccount = accounts[debit] as Account;
        const creditAccount = accounts[credit] as Account;
        return [
          {
            accountId: debitAccount.id,
            direction: 'debit',
            amount,
            currency: debitAccount.currency,
          },
          {
            accountId: creditAccount.id,
            direction: 'credit',
            amount,
            currency: creditAccount.currency,
          },
        ] satisfies EntryInput[];
      }),
      { minLength: legs.length * 2, maxLength: legs.length * 2 },
    ),
  );
}

const ledgerArb = accountsArb.chain((accounts) =>
  fc.tuple(
    fc.constant(accounts),
    fc.array(transactionArb(accounts), { minLength: 1, maxLength: 30 }),
  ),
);

/** Sum of debit-normal balances minus sum of credit-normal balances, per currency. */
function trialBalance(accounts: Iterable<Account>): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const account of accounts) {
    const signed = normalSide(account.type) === 'debit' ? account.balance : -account.balance;
    totals.set(account.currency, (totals.get(account.currency) ?? 0n) + signed);
  }
  return totals;
}

describe('ledger properties', () => {
  it('random balanced transactions keep the trial balance at zero in every currency', () => {
    fc.assert(
      fc.property(ledgerArb, ([initialAccounts, transactions]) => {
        const state = new Map(initialAccounts.map((account) => [account.id, account]));

        for (const entries of transactions) {
          for (const change of planPosting(entries, state)) {
            const account = state.get(change.accountId) as Account;
            expect(change.expectedVersion).toBe(account.version);
            state.set(change.accountId, {
              ...account,
              balance: change.newBalance,
              version: account.version + 1,
            });
          }
        }

        for (const [, total] of trialBalance(state.values())) {
          expect(total).toBe(0n);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('any change to a single amount of a balanced transaction is rejected', () => {
    fc.assert(
      fc.property(
        accountsArb.chain((accounts) =>
          fc.tuple(
            transactionArb(accounts),
            fc.nat(),
            fc.bigInt({ min: 1n, max: 10n ** 6n }),
            fc.boolean(),
          ),
        ),
        ([entries, index, delta, increase]) => {
          const target = index % entries.length;
          const tampered = entries.map((entry, i) => {
            if (i !== target) return entry;
            const amount = increase ? entry.amount + delta : entry.amount - delta;
            return { ...entry, amount };
          });
          fc.pre((tampered[target] as EntryInput).amount > 0n);
          expect(() => assertBalanced(tampered)).toThrow(UnbalancedTransactionError);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('every generated transaction is accepted by the balance check', () => {
    fc.assert(
      fc.property(
        accountsArb.chain((accounts) => transactionArb(accounts)),
        (entries) => {
          expect(() => assertBalanced(entries)).not.toThrow();
        },
      ),
    );
  });
});
