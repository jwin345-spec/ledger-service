import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountDto } from '../../src/services/dto.js';
import { auditLedger } from '../helpers/audit.js';
import {
  type EntrySpec,
  type TestContext,
  createAccount,
  createTestContext,
  postTransaction,
} from '../helpers/app.js';

/**
 * End-to-end counterpart of the pure property test: random balanced
 * transactions (and reversals of them) go through HTTP, the service layer,
 * SERIALIZABLE transactions and the database triggers. After every run the
 * ledger is audited from the raw entries table.
 */
let ctx: TestContext;
let accounts: AccountDto[];

beforeAll(async () => {
  ctx = await createTestContext();
  const specs = [
    { type: 'asset', currency: 'EUR' },
    { type: 'liability', currency: 'EUR' },
    { type: 'revenue', currency: 'EUR' },
    { type: 'expense', currency: 'EUR' },
    { type: 'asset', currency: 'USD' },
    { type: 'equity', currency: 'USD' },
    { type: 'liability', currency: 'USD' },
  ] as const;
  accounts = [];
  for (const spec of specs) {
    accounts.push(await createAccount(ctx.app, { ...spec, allowNegativeBalance: true }));
  }
});

afterAll(async () => {
  await ctx.close();
});

const legArb = fc
  .record({
    debit: fc.nat({ max: 6 }),
    credit: fc.nat({ max: 6 }),
    amount: fc.bigInt({ min: 1n, max: 2n ** 62n / 1_000n }),
  })
  .filter(({ debit, credit }) => debit < 4 === credit < 4); // same currency block

const commandArb = fc.record({
  legs: fc.array(legArb, { minLength: 1, maxLength: 3 }),
  reverse: fc.boolean(),
});

describe('ledger properties over HTTP + Postgres', () => {
  it('random balanced transactions and reversals keep the trial balance at zero', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(commandArb, { minLength: 1, maxLength: 6 }), async (commands) => {
        for (const { legs, reverse } of commands) {
          const entries: EntrySpec[] = legs.flatMap(({ debit, credit, amount }) => {
            const debitAccount = accounts[debit] as AccountDto;
            const creditAccount = accounts[credit] as AccountDto;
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
            ];
          });
          const response = await postTransaction(ctx.app, entries);
          expect(response.statusCode).toBe(201);

          if (reverse) {
            const reversal = await ctx.app.inject({
              method: 'POST',
              url: `/transactions/${response.json().id}/reverse`,
            });
            expect(reversal.statusCode).toBe(201);
          }
        }

        const audit = await auditLedger(ctx.db);
        expect(audit.drift).toEqual([]);
        for (const [, net] of audit.trialBalance) {
          expect(net).toBe(0n);
        }

        // The accounting equation: debit-normal balances equal credit-normal ones.
        for (const currency of ['EUR', 'USD']) {
          let total = 0n;
          for (const account of accounts.filter((a) => a.currency === currency)) {
            const balance = audit.balances.get(account.id) ?? 0n;
            total += account.type === 'asset' || account.type === 'expense' ? balance : -balance;
          }
          expect(total).toBe(0n);
        }
      }),
      { numRuns: 25 },
    );
  });
});
