import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountDto, TransactionDto } from '../../src/services/dto.js';
import { auditLedger } from '../helpers/audit.js';
import {
  type TestContext,
  balanceOf,
  createAccount,
  createTestContext,
  expectTransaction,
  postTransaction,
  transfer,
} from '../helpers/app.js';

let ctx: TestContext;
let cash: AccountDto;
let alice: AccountDto;
let bob: AccountDto;
let fees: AccountDto;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  cash = await createAccount(ctx.app, { type: 'asset', name: 'Bank', allowNegativeBalance: true });
  alice = await createAccount(ctx.app, { type: 'liability', name: 'Alice' });
  bob = await createAccount(ctx.app, { type: 'liability', name: 'Bob' });
  fees = await createAccount(ctx.app, { type: 'revenue', name: 'Fees' });
});

describe('POST /transactions', () => {
  it('posts a deposit and updates both balances in their normal direction', async () => {
    const tx = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 10_000));

    expect(tx.entries).toHaveLength(2);
    expect(tx.reversesTransactionId).toBeNull();
    expect(await balanceOf(ctx.app, cash.id)).toBe(10_000n);
    expect(await balanceOf(ctx.app, alice.id)).toBe(10_000n);
  });

  it('posts a multi-leg payment with a fee', async () => {
    await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 1_000));

    const response = await postTransaction(ctx.app, [
      { accountId: alice.id, direction: 'debit', amount: 1_000 },
      { accountId: bob.id, direction: 'credit', amount: 975 },
      { accountId: fees.id, direction: 'credit', amount: 25 },
    ]);
    await expectTransaction(response);

    expect(await balanceOf(ctx.app, alice.id)).toBe(0n);
    expect(await balanceOf(ctx.app, bob.id)).toBe(975n);
    expect(await balanceOf(ctx.app, fees.id)).toBe(25n);
  });

  it('handles amounts beyond the float-safe range exactly', async () => {
    const huge = (2n ** 60n + 7n).toString();
    await expectTransaction(await transfer(ctx.app, cash.id, alice.id, huge));
    expect(await balanceOf(ctx.app, alice.id)).toBe(2n ** 60n + 7n);
  });

  it('rejects unbalanced transactions with 422 and writes nothing', async () => {
    const response = await postTransaction(ctx.app, [
      { accountId: cash.id, direction: 'debit', amount: 100 },
      { accountId: alice.id, direction: 'credit', amount: 99 },
    ]);

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      type: '/problems/unbalanced-transaction',
      currency: 'EUR',
      debits: '100',
      credits: '99',
    });
    expect(await balanceOf(ctx.app, cash.id)).toBe(0n);
  });

  it('rejects overdrafts on non-overdraftable accounts with 422', async () => {
    await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 500));
    const response = await transfer(ctx.app, alice.id, bob.id, 501);

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      type: '/problems/insufficient-funds',
      accountId: alice.id,
      balance: '500',
      resultingBalance: '-1',
    });
    expect(await balanceOf(ctx.app, alice.id)).toBe(500n);
    expect(await balanceOf(ctx.app, bob.id)).toBe(0n);
  });

  it('rejects entries whose currency does not match the account', async () => {
    const response = await transfer(ctx.app, cash.id, alice.id, 100, { currency: 'USD' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ type: '/problems/currency-mismatch' });
  });

  it('rejects references to unknown accounts', async () => {
    const response = await transfer(ctx.app, cash.id, randomUUID(), 100);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ type: '/problems/account-not-found' });
  });

  it.each([
    ['a single entry', [{ direction: 'debit', amount: '1' }]],
    [
      'a zero amount',
      [
        { direction: 'debit', amount: '0' },
        { direction: 'credit', amount: '0' },
      ],
    ],
    [
      'a decimal amount',
      [
        { direction: 'debit', amount: '1.5' },
        { direction: 'credit', amount: '1.5' },
      ],
    ],
    [
      'a numeric amount',
      [
        { direction: 'debit', amount: 1 },
        { direction: 'credit', amount: 1 },
      ],
    ],
    [
      'a negative amount',
      [
        { direction: 'debit', amount: '-5' },
        { direction: 'credit', amount: '-5' },
      ],
    ],
    [
      'an unknown direction',
      [
        { direction: 'up', amount: '1' },
        { direction: 'credit', amount: '1' },
      ],
    ],
    [
      'an amount beyond BIGINT',
      [
        { direction: 'debit', amount: '9223372036854775808' },
        { direction: 'credit', amount: '9223372036854775808' },
      ],
    ],
  ])('rejects %s with 400', async (_label, legs) => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      headers: { 'idempotency-key': randomUUID() },
      payload: {
        entries: legs.map((leg) => ({ accountId: cash.id, currency: 'EUR', ...leg })),
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().type).toBe('/problems/validation-error');
  });
});

describe('GET /transactions/:id', () => {
  it('returns the transaction with its entries', async () => {
    const posted = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 42));
    const response = await ctx.app.inject({ method: 'GET', url: `/transactions/${posted.id}` });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(posted);
  });

  it('returns 404 for unknown transactions', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: `/transactions/${randomUUID()}` });
    expect(response.statusCode).toBe(404);
    expect(response.json().type).toBe('/problems/transaction-not-found');
  });
});

describe('POST /transactions/:id/reverse', () => {
  it('posts the mirror image and restores balances, leaving the original untouched', async () => {
    const original = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 300));

    const response = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${original.id}/reverse`,
      payload: { description: 'customer refund' },
    });
    expect(response.statusCode).toBe(201);
    const reversal = response.json<TransactionDto>();

    expect(reversal.reversesTransactionId).toBe(original.id);
    expect(reversal.description).toBe('customer refund');
    expect(reversal.entries.map((e) => [e.accountId, e.direction, e.amount])).toEqual(
      original.entries.map((e) => [
        e.accountId,
        e.direction === 'debit' ? 'credit' : 'debit',
        e.amount,
      ]),
    );
    expect(await balanceOf(ctx.app, cash.id)).toBe(0n);
    expect(await balanceOf(ctx.app, alice.id)).toBe(0n);

    const reread = await ctx.app.inject({ method: 'GET', url: `/transactions/${original.id}` });
    expect(reread.json()).toEqual({ ...original, reversedByTransactionId: reversal.id });
  });

  it('works without a request body', async () => {
    const original = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 1));
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${original.id}/reverse`,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().description).toBe(`Reversal of ${original.id}`);
  });

  it('refuses to reverse the same transaction twice', async () => {
    const original = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 300));
    const first = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${original.id}/reverse`,
    });
    const second = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${original.id}/reverse`,
    });

    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      type: '/problems/transaction-already-reversed',
      reversalTransactionId: first.json().id,
    });
    expect(await balanceOf(ctx.app, alice.id)).toBe(0n);
  });

  it('refuses to reverse a reversal', async () => {
    const original = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 5));
    const reversal = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${original.id}/reverse`,
    });
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${reversal.json().id}/reverse`,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().type).toBe('/problems/reversal-not-reversible');
  });

  it('refuses a reversal that would overdraw an account whose funds were spent', async () => {
    const deposit = await expectTransaction(await transfer(ctx.app, cash.id, alice.id, 100));
    await expectTransaction(await transfer(ctx.app, alice.id, bob.id, 80));

    const response = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${deposit.id}/reverse`,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().type).toBe('/problems/insufficient-funds');
  });

  it('returns 404 when the transaction does not exist', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${randomUUID()}/reverse`,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('ledger integrity', () => {
  it('keeps cached balances equal to the entry history and the trial balance at zero', async () => {
    const audit = await auditLedger(ctx.db);
    expect(audit.drift).toEqual([]);
    for (const [, net] of audit.trialBalance) {
      expect(net).toBe(0n);
    }
  });
});
