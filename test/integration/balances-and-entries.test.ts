import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountDto, EntryDto, TransactionDto } from '../../src/services/dto.js';
import {
  type TestContext,
  createAccount,
  createTestContext,
  expectTransaction,
  transfer,
} from '../helpers/app.js';

let ctx: TestContext;
let cash: AccountDto;
let wallet: AccountDto;
const posted: TransactionDto[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
  cash = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
  wallet = await createAccount(ctx.app, { type: 'liability' });

  // Deposits of 100, 200, ..., 700 spaced out in time for asOf queries.
  for (let i = 1; i <= 7; i++) {
    posted.push(await expectTransaction(await transfer(ctx.app, cash.id, wallet.id, i * 100)));
    await sleep(5);
  }
});

afterAll(async () => {
  await ctx.close();
});

describe('GET /accounts/:id/balance', () => {
  it('returns the current balance', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: `/accounts/${wallet.id}/balance` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accountId: wallet.id,
      currency: 'EUR',
      balance: '2800',
      asOf: null,
    });
  });

  it('recomputes historical balances from entries, inclusive of asOf', async () => {
    const third = posted[2] as TransactionDto;
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${wallet.id}/balance?asOf=${encodeURIComponent(third.postedAt)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ balance: '600', asOf: third.postedAt });
  });

  it('accepts timestamps with an offset', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${cash.id}/balance?asOf=${encodeURIComponent('2000-01-01T00:00:00+02:00')}`,
    });
    expect(response.json()).toMatchObject({ balance: '0', asOf: '1999-12-31T22:00:00.000Z' });
  });

  it('agrees with the cached balance for a timestamp in the future', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${cash.id}/balance?asOf=${future}`,
    });
    expect(response.json().balance).toBe('2800');
  });

  it('rejects malformed timestamps', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${wallet.id}/balance?asOf=yesterday`,
    });
    expect(response.statusCode).toBe(400);
  });

  it('returns 404 for unknown accounts', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${randomUUID()}/balance`,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('GET /accounts/:id/entries', () => {
  it('pages through the statement newest first without gaps or duplicates', async () => {
    const amounts: string[] = [];
    const ids: string[] = [];
    let url = `/accounts/${wallet.id}/entries?limit=3`;
    let pages = 0;

    for (;;) {
      const response = await ctx.app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      const page = response.json<{ data: EntryDto[]; nextCursor: string | null }>();
      pages++;
      for (const entry of page.data) {
        expect(entry).toMatchObject({ accountId: wallet.id, direction: 'credit', currency: 'EUR' });
        amounts.push(entry.amount);
        ids.push(entry.id);
      }
      if (!page.nextCursor) break;
      url = `/accounts/${wallet.id}/entries?limit=3&cursor=${page.nextCursor}`;
    }

    expect(pages).toBe(3);
    expect(amounts).toEqual(['700', '600', '500', '400', '300', '200', '100']);
    expect(new Set(ids).size).toBe(7);
  });

  it('links entries back to their transactions', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${wallet.id}/entries?limit=1`,
    });
    const [latest] = response.json<{ data: EntryDto[] }>().data;
    expect(latest?.transactionId).toBe(posted.at(-1)?.id);
    expect(latest?.postedAt).toBe(posted.at(-1)?.postedAt);
  });

  it('validates the limit', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${wallet.id}/entries?limit=0`,
    });
    expect(response.statusCode).toBe(400);
  });

  it('returns 404 for unknown accounts', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/accounts/${randomUUID()}/entries`,
    });
    expect(response.statusCode).toBe(404);
  });
});
