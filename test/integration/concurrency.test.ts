import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountDto } from '../../src/services/dto.js';
import { auditLedger } from '../helpers/audit.js';
import {
  type TestContext,
  balanceOf,
  createAccount,
  createTestContext,
  expectTransaction,
  transfer,
} from '../helpers/app.js';

/**
 * These tests fire many balance-affecting requests at once. Against PGlite
 * (the default) they are queued by the driver; against a real Postgres server
 * (TEST_DATABASE_URL, as in CI) they genuinely interleave, conflict, abort
 * with SQLSTATE 40001 and get retried. The assertions are identical: no lost
 * updates, no overdrafts, no drift between cached balances and entries.
 */
let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext({ maxTransactionAttempts: 50 });
});

afterAll(async () => {
  await ctx.close();
});

async function expectConsistentLedger(): Promise<void> {
  const audit = await auditLedger(ctx.db);
  expect(audit.drift).toEqual([]);
  for (const [, net] of audit.trialBalance) {
    expect(net).toBe(0n);
  }
}

describe('concurrent postings', () => {
  it('never overdraws a wallet when competing withdrawals exceed its balance', async () => {
    const bank = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
    const wallet = await createAccount(ctx.app, { type: 'liability' });
    const merchant = await createAccount(ctx.app, { type: 'liability' });
    await expectTransaction(await transfer(ctx.app, bank.id, wallet.id, 1_000));

    // 30 concurrent withdrawals of 100 against a balance of 1 000.
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => transfer(ctx.app, wallet.id, merchant.id, 100)),
    );
    const statuses = responses.map((r) => r.statusCode);
    const succeeded = statuses.filter((s) => s === 201).length;

    // Every request ends in a definite outcome: posted, rejected for funds, or
    // (only if retries are exhausted under extreme contention) a retryable 503.
    expect(statuses.every((s) => s === 201 || s === 422 || s === 503)).toBe(true);
    expect(succeeded).toBeLessThanOrEqual(10);
    if (!statuses.includes(503)) {
      expect(succeeded).toBe(10);
    }

    expect(await balanceOf(ctx.app, wallet.id)).toBe(1_000n - BigInt(succeeded) * 100n);
    expect(await balanceOf(ctx.app, merchant.id)).toBe(BigInt(succeeded) * 100n);
    await expectConsistentLedger();
  });

  it('shows no balance drift after a storm of random transfers between accounts', async () => {
    const bank = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
    const wallets: AccountDto[] = [];
    for (let i = 0; i < 5; i++) {
      const wallet = await createAccount(ctx.app, { type: 'liability', name: `wallet-${i}` });
      await expectTransaction(await transfer(ctx.app, bank.id, wallet.id, 10_000));
      wallets.push(wallet);
    }

    // Deterministic pseudo-random pairs so failures are reproducible.
    let seed = 42;
    const next = () => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff);
    const transfers = Array.from({ length: 60 }, () => {
      const from = wallets[next() % wallets.length] as AccountDto;
      let to = wallets[next() % wallets.length] as AccountDto;
      if (to.id === from.id) to = bank;
      return { from, to, amount: BigInt((next() % 2_500) + 1) };
    });

    const responses = await Promise.all(
      transfers.map(({ from, to, amount }) => transfer(ctx.app, from.id, to.id, amount)),
    );

    // Replay the successful transfers serially on an in-memory model and
    // compare: concurrency must not change the outcome of what was accepted.
    const expected = new Map<string, bigint>([[bank.id, 50_000n]]);
    for (const wallet of wallets) expected.set(wallet.id, 10_000n);
    responses.forEach((response, index) => {
      expect([201, 422, 503]).toContain(response.statusCode);
      if (response.statusCode !== 201) return;
      const { from, to, amount } = transfers[index] as (typeof transfers)[number];
      // Wallets are credit-normal: a debit decreases, a credit increases.
      expected.set(from.id, (expected.get(from.id) as bigint) - amount);
      expected.set(to.id, (expected.get(to.id) as bigint) + (to.id === bank.id ? -amount : amount));
    });

    for (const [accountId, balance] of expected) {
      expect(await balanceOf(ctx.app, accountId)).toBe(balance);
    }
    for (const wallet of wallets) {
      expect(await balanceOf(ctx.app, wallet.id)).toBeGreaterThanOrEqual(0n);
    }
    await expectConsistentLedger();
  });
});
