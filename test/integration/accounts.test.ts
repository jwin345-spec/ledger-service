import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountDto } from '../../src/services/dto.js';
import { type TestContext, createAccount, createTestContext } from '../helpers/app.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

describe('POST /accounts', () => {
  it('opens an account with a zero balance', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/accounts',
      payload: { name: '  Alice wallet  ', type: 'liability', currency: 'EUR' },
    });

    expect(response.statusCode).toBe(201);
    const account = response.json<AccountDto>();
    expect(account).toMatchObject({
      name: 'Alice wallet',
      type: 'liability',
      currency: 'EUR',
      allowNegativeBalance: false,
      balance: '0',
    });
    expect(account.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(account.createdAt).toISOString()).toBe(account.createdAt);
  });

  it('rejects invalid input with a problem document listing every issue', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/accounts',
      payload: { name: '', type: 'piggy-bank', currency: 'eur' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    const problem = response.json();
    expect(problem).toMatchObject({
      type: '/problems/validation-error',
      status: 400,
      instance: '/accounts',
    });
    const paths = problem.errors.map((e: { path: string }) => e.path).sort();
    expect(paths).toEqual(['/currency', '/name', '/type']);
  });

  it('rejects malformed JSON as a problem document', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/accounts',
      headers: { 'content-type': 'application/json' },
      payload: '{"name":',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: 'about:blank', status: 400 });
  });
});

describe('GET /accounts/:id', () => {
  it('returns the account', async () => {
    const created = await createAccount(ctx.app, { type: 'asset', currency: 'USD' });
    const response = await ctx.app.inject({ method: 'GET', url: `/accounts/${created.id}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(created);
  });

  it('returns 404 problem for unknown accounts', async () => {
    const id = randomUUID();
    const response = await ctx.app.inject({ method: 'GET', url: `/accounts/${id}` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      type: '/problems/account-not-found',
      title: 'Account not found',
      status: 404,
      accountId: id,
    });
  });

  it('returns 400 for malformed ids', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/accounts/not-a-uuid' });
    expect(response.statusCode).toBe(400);
  });
});

describe('GET /accounts', () => {
  it('pages through every account exactly once', async () => {
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(await createAccount(ctx.app, { type: 'expense', name: `page-${i}` }));
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const response = await ctx.app.inject({ method: 'GET', url: `/accounts${query}` });
      expect(response.statusCode).toBe(200);
      const page = response.json<{ data: AccountDto[]; nextCursor: string | null }>();
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((a) => a.id));
      cursor = page.nextCursor;
    } while (cursor);

    expect(new Set(seen).size).toBe(seen.length);
    for (const account of created) {
      expect(seen).toContain(account.id);
    }
  });

  it('rejects a tampered cursor', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/accounts?cursor=garbage' });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0]).toMatchObject({ location: 'querystring', path: '/cursor' });
  });
});
