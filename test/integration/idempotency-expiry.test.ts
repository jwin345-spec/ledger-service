import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findIdempotencyKey,
  purgeExpiredIdempotencyKeys,
} from '../../src/repositories/idempotency-repository.js';
import type { AccountDto, TransactionDto } from '../../src/services/dto.js';
import {
  type TestContext,
  balanceOf,
  createAccount,
  createTestContext,
  transfer,
} from '../helpers/app.js';

const TTL_HOURS = 24;
const TTL_SECONDS = TTL_HOURS * 3_600;

let ctx: TestContext;
let cash: AccountDto;
let wallet: AccountDto;

beforeAll(async () => {
  ctx = await createTestContext({ idempotencyKeyTtlHours: TTL_HOURS });
  cash = await createAccount(ctx.app, { type: 'asset', allowNegativeBalance: true });
  wallet = await createAccount(ctx.app, { type: 'liability' });
});

afterAll(async () => {
  await ctx.close();
});

/** Moves a stored key's creation time into the past, as if it were `hours` old. */
async function age(key: string, hours: number): Promise<void> {
  await sql`
    update idempotency_keys set created_at = now() - make_interval(hours => ${hours})
    where key = ${key}
  `.execute(ctx.db);
}

async function keyExists(key: string): Promise<boolean> {
  return (await findIdempotencyKey(ctx.db, key)) !== undefined;
}

describe('idempotency key expiry', () => {
  it('still replays a key that is inside the TTL', async () => {
    const key = randomUUID();
    const first = await transfer(ctx.app, cash.id, wallet.id, 10, { idempotencyKey: key });
    await age(key, TTL_HOURS - 1);

    const replay = await transfer(ctx.app, cash.id, wallet.id, 10, { idempotencyKey: key });
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(first.json());
  });

  it('treats an expired key as unused and posts again', async () => {
    const key = randomUUID();
    const balanceBefore = await balanceOf(ctx.app, wallet.id);
    const first = await transfer(ctx.app, cash.id, wallet.id, 20, { idempotencyKey: key });
    await age(key, TTL_HOURS + 1);

    const second = await transfer(ctx.app, cash.id, wallet.id, 20, { idempotencyKey: key });
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBeUndefined();
    expect(second.json<TransactionDto>().id).not.toBe(first.json<TransactionDto>().id);
    expect(await balanceOf(ctx.app, wallet.id)).toBe(balanceBefore + 40n);

    // The key now protects the new posting, starting a fresh TTL window.
    const replay = await transfer(ctx.app, cash.id, wallet.id, 20, { idempotencyKey: key });
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(second.json());
  });

  it('accepts a different body under an expired key instead of answering 409', async () => {
    const key = randomUUID();
    await transfer(ctx.app, cash.id, wallet.id, 30, { idempotencyKey: key });
    await age(key, TTL_HOURS + 1);

    const reused = await transfer(ctx.app, cash.id, wallet.id, 31, { idempotencyKey: key });
    expect(reused.statusCode).toBe(201);
    expect(reused.json<TransactionDto>().entries[0]?.amount).toBe('31');
  });

  it('posts once when concurrent requests reuse the same expired key', async () => {
    const key = randomUUID();
    await transfer(ctx.app, cash.id, wallet.id, 5, { idempotencyKey: key });
    await age(key, TTL_HOURS + 1);
    const balanceBefore = await balanceOf(ctx.app, wallet.id);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        transfer(ctx.app, cash.id, wallet.id, 5, { idempotencyKey: key }),
      ),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    expect(new Set(responses.map((r) => r.json<TransactionDto>().id)).size).toBe(1);
    expect(await balanceOf(ctx.app, wallet.id)).toBe(balanceBefore + 5n);
  });

  it('never expires keys when the TTL is 0', async () => {
    const forever = await createTestContext({ idempotencyKeyTtlHours: 0 });
    try {
      const bank = await createAccount(forever.app, { type: 'asset', allowNegativeBalance: true });
      const user = await createAccount(forever.app, { type: 'liability' });
      const key = randomUUID();
      await transfer(forever.app, bank.id, user.id, 1, { idempotencyKey: key });
      await sql`
        update idempotency_keys set created_at = now() - interval '10 years' where key = ${key}
      `.execute(forever.db);

      const replay = await transfer(forever.app, bank.id, user.id, 1, { idempotencyKey: key });
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(await balanceOf(forever.app, user.id)).toBe(1n);
    } finally {
      await forever.close();
    }
  });
});

describe('purgeExpiredIdempotencyKeys', () => {
  it('deletes only expired keys, across several batches', async () => {
    await purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: TTL_SECONDS });

    const expired = Array.from({ length: 7 }, () => randomUUID());
    const fresh = Array.from({ length: 3 }, () => randomUUID());
    for (const key of [...expired, ...fresh]) {
      await transfer(ctx.app, cash.id, wallet.id, 1, { idempotencyKey: key });
    }
    for (const key of expired) {
      await age(key, TTL_HOURS + 2);
    }
    const balanceBefore = await balanceOf(ctx.app, wallet.id);

    const deleted = await purgeExpiredIdempotencyKeys(ctx.db, {
      ttlSeconds: TTL_SECONDS,
      batchSize: 3,
    });

    expect(deleted).toBe(expired.length);
    for (const key of expired) {
      expect(await keyExists(key)).toBe(false);
    }
    for (const key of fresh) {
      expect(await keyExists(key)).toBe(true);
    }
    // Purging keys never touches the ledger itself.
    expect(await balanceOf(ctx.app, wallet.id)).toBe(balanceBefore);
    expect(await purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: TTL_SECONDS })).toBe(0);
  });

  it('handles a backlog that is an exact multiple of the batch size', async () => {
    await purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: TTL_SECONDS });
    const keys = Array.from({ length: 4 }, () => randomUUID());
    for (const key of keys) {
      await transfer(ctx.app, cash.id, wallet.id, 1, { idempotencyKey: key });
      await age(key, TTL_HOURS * 2);
    }

    expect(
      await purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: TTL_SECONDS, batchSize: 2 }),
    ).toBe(4);
  });

  it('rejects a non-positive TTL or batch size', async () => {
    await expect(purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      purgeExpiredIdempotencyKeys(ctx.db, { ttlSeconds: TTL_SECONDS, batchSize: 0 }),
    ).rejects.toThrow(RangeError);
  });
});
