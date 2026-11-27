import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/database.js';
import type { AccountDto, TransactionDto } from '../../src/services/dto.js';
import {
  type TestContext,
  createAccount,
  createTestContext,
  expectTransaction,
  transfer,
} from '../helpers/app.js';

/**
 * Defence in depth: these bypass the service layer entirely and talk SQL to
 * prove the database rejects corrupt ledgers on its own.
 */
let ctx: TestContext;
let db: Db;
let cash: AccountDto;
let wallet: AccountDto;
let posted: TransactionDto;

beforeAll(async () => {
  ctx = await createTestContext();
  db = ctx.db;
  cash = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
  wallet = await createAccount(ctx.app, { type: 'liability' });
  posted = await expectTransaction(await transfer(ctx.app, cash.id, wallet.id, 100));
});

afterAll(async () => {
  await ctx.close();
});

async function insertRawTransaction(
  entries: { accountId: string; direction: string; amount: number; currency?: string }[],
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const id = randomUUID();
    await sql`insert into transactions (id, description) values (${id}, 'raw')`.execute(tx);
    for (const entry of entries) {
      await sql`
        insert into entries (id, transaction_id, account_id, currency, direction, amount, posted_at)
        values (${randomUUID()}, ${id}, ${entry.accountId}, ${entry.currency ?? 'EUR'},
                ${entry.direction}, ${entry.amount}, now())
      `.execute(tx);
    }
  });
}

function sqlState(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

describe('database invariants', () => {
  it('accepts a balanced transaction written directly', async () => {
    await expect(
      insertRawTransaction([
        { accountId: cash.id, direction: 'debit', amount: 5 },
        { accountId: wallet.id, direction: 'credit', amount: 5 },
      ]),
    ).resolves.toBeUndefined();
  });

  it('rejects an unbalanced transaction at commit time', async () => {
    const error = await insertRawTransaction([
      { accountId: cash.id, direction: 'debit', amount: 5 },
      { accountId: wallet.id, direction: 'credit', amount: 4 },
    ]).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('LG001');
  });

  it('rejects a transaction with a single entry', async () => {
    const error = await insertRawTransaction([
      { accountId: cash.id, direction: 'debit', amount: 5 },
    ]).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('LG001');
  });

  it('rejects a transaction header without entries', async () => {
    const error = await insertRawTransaction([]).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('LG001');
  });

  it('rejects an entry whose currency differs from its account', async () => {
    const error = await insertRawTransaction([
      { accountId: cash.id, direction: 'debit', amount: 5, currency: 'USD' },
      { accountId: wallet.id, direction: 'credit', amount: 5, currency: 'USD' },
    ]).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('23503'); // foreign_key_violation on (account_id, currency)
  });

  it('rejects non-positive amounts', async () => {
    const error = await insertRawTransaction([
      { accountId: cash.id, direction: 'debit', amount: 0 },
      { accountId: wallet.id, direction: 'credit', amount: 0 },
    ]).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('23514'); // check_violation
  });

  it.each([
    ['update entries', () => sql`update entries set amount = amount + 1`],
    ['delete entries', () => sql`delete from entries`],
    ['truncate entries', () => sql`truncate entries`],
    ['update transactions', () => sql`update transactions set description = 'edited'`],
    ['delete transactions', () => sql`delete from transactions`],
  ])('forbids: %s', async (_label, statement) => {
    const error = await statement()
      .execute(db)
      .catch((e: unknown) => e);
    expect(sqlState(error)).toBe('LG002');
  });

  it('forbids changing an account currency or type', async () => {
    const error = await sql`update accounts set currency = 'USD' where id = ${cash.id}`
      .execute(db)
      .catch((e: unknown) => e);
    expect(sqlState(error)).toBe('LG002');
  });

  it('forbids a negative cached balance on a non-overdraftable account', async () => {
    const error = await sql`update accounts set balance = -1 where id = ${wallet.id}`
      .execute(db)
      .catch((e: unknown) => e);
    expect(sqlState(error)).toBe('23514');
  });

  it('allows at most one reversal per transaction', async () => {
    const attempt = () =>
      db.transaction().execute(async (tx) => {
        const id = randomUUID();
        await sql`insert into transactions (id, description, reverses_transaction_id)
                  values (${id}, 'manual reversal', ${posted.id})`.execute(tx);
        for (const [accountId, direction] of [
          [cash.id, 'credit'],
          [wallet.id, 'debit'],
        ] as const) {
          await sql`insert into entries (id, transaction_id, account_id, currency, direction, amount, posted_at)
                    values (${randomUUID()}, ${id}, ${accountId}, 'EUR', ${direction}, 100, now())`.execute(
            tx,
          );
        }
      });
    await attempt();
    const error = await attempt().catch((e: unknown) => e);
    expect(sqlState(error)).toBe('23505');
  });
});
