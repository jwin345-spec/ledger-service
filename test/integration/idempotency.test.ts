import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountDto, TransactionDto } from '../../src/services/dto.js';
import {
  type TestContext,
  balanceOf,
  createAccount,
  createTestContext,
  postTransaction,
  transfer,
} from '../helpers/app.js';

let ctx: TestContext;
let cash: AccountDto;
let wallet: AccountDto;

beforeAll(async () => {
  ctx = await createTestContext();
  cash = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
  wallet = await createAccount(ctx.app, { type: 'liability' });
});

afterAll(async () => {
  await ctx.close();
});

async function countTransactions(): Promise<number> {
  const result = await sql<{ count: bigint }>`select count(*) as count from transactions`.execute(
    ctx.db,
  );
  return Number(result.rows[0]?.count);
}

describe('Idempotency-Key on POST /transactions', () => {
  it('is required', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      payload: {
        entries: [
          { accountId: cash.id, direction: 'debit', amount: '1', currency: 'EUR' },
          { accountId: wallet.id, direction: 'credit', amount: '1', currency: 'EUR' },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors).toContainEqual(
      expect.objectContaining({ location: 'headers', path: '/idempotency-key' }),
    );
  });

  it('replays the original response for a retried request without posting twice', async () => {
    const key = randomUUID();
    const before = await countTransactions();

    const first = await transfer(ctx.app, cash.id, wallet.id, 250, { idempotencyKey: key });
    const second = await transfer(ctx.app, cash.id, wallet.id, 250, { idempotencyKey: key });

    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await countTransactions()).toBe(before + 1);
    expect(await balanceOf(ctx.app, wallet.id)).toBe(250n);
  });

  it('replays the original snapshot even after the transaction is reversed', async () => {
    const key = randomUUID();
    const first = await transfer(ctx.app, cash.id, wallet.id, 10, { idempotencyKey: key });
    await ctx.app.inject({ method: 'POST', url: `/transactions/${first.json().id}/reverse` });

    const replay = await transfer(ctx.app, cash.id, wallet.id, 10, { idempotencyKey: key });
    expect(replay.json()).toEqual(first.json());
    expect(replay.json().reversedByTransactionId).toBeNull();
  });

  it('treats key order in the JSON body as irrelevant', async () => {
    const key = randomUUID();
    const entries = [
      { accountId: cash.id, direction: 'debit', amount: '5', currency: 'EUR' },
      { accountId: wallet.id, direction: 'credit', amount: '5', currency: 'EUR' },
    ];
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      headers: { 'idempotency-key': key },
      payload: { description: 'x', entries },
    });
    const second = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      headers: { 'idempotency-key': key, 'content-type': 'application/json' },
      payload: JSON.stringify({
        entries: entries.map(({ currency, amount, direction, accountId }) => ({
          currency,
          amount,
          direction,
          accountId,
        })),
        description: 'x',
      }),
    });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
  });

  it('rejects the same key with a different payload with 409', async () => {
    const key = randomUUID();
    await transfer(ctx.app, cash.id, wallet.id, 100, { idempotencyKey: key });
    const conflicting = await transfer(ctx.app, cash.id, wallet.id, 101, { idempotencyKey: key });

    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json()).toMatchObject({ type: '/problems/idempotency-key-reused', key });
  });

  it('does not burn the key when the request fails a business rule', async () => {
    const key = randomUUID();
    const drained = await createAccount(ctx.app, { type: 'liability' });
    const rejected = await transfer(ctx.app, drained.id, cash.id, 50, { idempotencyKey: key });
    expect(rejected.statusCode).toBe(422);

    await transfer(ctx.app, cash.id, drained.id, 50);
    const retried = await transfer(ctx.app, drained.id, cash.id, 50, { idempotencyKey: key });
    expect(retried.statusCode).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
  });

  it('posts exactly once when the same request races itself', async () => {
    const key = randomUUID();
    const before = await countTransactions();
    const balanceBefore = await balanceOf(ctx.app, wallet.id);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        postTransaction(
          ctx.app,
          [
            { accountId: cash.id, direction: 'debit', amount: 7 },
            { accountId: wallet.id, direction: 'credit', amount: 7 },
          ],
          { idempotencyKey: key, description: 'race' },
        ),
      ),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(8).fill(201));
    const ids = new Set(responses.map((r) => r.json<TransactionDto>().id));
    expect(ids.size).toBe(1);
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(7);
    expect(await countTransactions()).toBe(before + 1);
    expect(await balanceOf(ctx.app, wallet.id)).toBe(balanceBefore + 7n);
  });
});
