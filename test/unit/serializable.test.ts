import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/database.js';
import {
  OptimisticLockError,
  isTransientError,
  withSerializableRetry,
} from '../../src/db/serializable.js';
import { ConcurrencyConflictError } from '../../src/domain/errors.js';

/** A stand-in for Kysely exposing only the transaction builder chain. */
function fakeDb(outcomes: (Error | undefined)[]) {
  const isolationLevels: string[] = [];
  let calls = 0;
  const db = {
    transaction: () => ({
      setIsolationLevel: (level: string) => {
        isolationLevels.push(level);
        return {
          execute: async (work: (tx: unknown) => Promise<unknown>) => {
            const outcome = outcomes[calls++];
            if (outcome instanceof Error) {
              throw outcome;
            }
            return work({});
          },
        };
      },
    }),
  };
  return { db: db as unknown as Db, isolationLevels, calls: () => calls };
}

const serializationFailure = Object.assign(new Error('could not serialize access'), {
  code: '40001',
});

describe('isTransientError', () => {
  it.each([
    [{ code: '40001' }, true],
    [{ code: '40P01' }, true],
    [{ code: '23505', constraint: 'idempotency_keys_pkey' }, true],
    [{ code: '23505', constraint: 'transactions_reverses_transaction_id_key' }, true],
    [{ code: '23505', constraint: 'accounts_pkey' }, false],
    [{ code: '23503' }, false],
    [new OptimisticLockError('acc'), true],
    [new Error('boom'), false],
    [null, false],
  ])('%o -> %s', (error, expected) => {
    expect(isTransientError(error)).toBe(expected);
  });
});

describe('withSerializableRetry', () => {
  it('runs the work in a SERIALIZABLE transaction', async () => {
    const { db, isolationLevels } = fakeDb([undefined]);
    await expect(withSerializableRetry(db, async () => 'ok', { maxAttempts: 3 })).resolves.toBe(
      'ok',
    );
    expect(isolationLevels).toEqual(['serializable']);
  });

  it('retries serialization failures and eventually succeeds', async () => {
    const { db, calls } = fakeDb([serializationFailure, serializationFailure, undefined]);
    const onRetry = vi.fn();
    const result = await withSerializableRetry(db, async () => 42, {
      maxAttempts: 5,
      baseDelayMs: 0,
      onRetry,
    });
    expect(result).toBe(42);
    expect(calls()).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('gives up with a ConcurrencyConflictError after maxAttempts', async () => {
    const { db, calls } = fakeDb(Array(10).fill(serializationFailure));
    await expect(
      withSerializableRetry(db, async () => 1, { maxAttempts: 4, baseDelayMs: 0 }),
    ).rejects.toBeInstanceOf(ConcurrencyConflictError);
    expect(calls()).toBe(4);
  });

  it('does not retry non-transient errors', async () => {
    const failure = Object.assign(new Error('check violation'), { code: '23514' });
    const { db, calls } = fakeDb([failure]);
    await expect(withSerializableRetry(db, async () => 1, { maxAttempts: 5 })).rejects.toBe(
      failure,
    );
    expect(calls()).toBe(1);
  });
});
