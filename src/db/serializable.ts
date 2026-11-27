import { setTimeout as sleep } from 'node:timers/promises';
import type { Transaction } from 'kysely';
import { ConcurrencyConflictError } from '../domain/errors.js';
import type { Db } from './database.js';
import type { Database } from './schema.js';

export type Tx = Transaction<Database>;

/** SQLSTATEs that mean "nothing was written, try the whole transaction again". */
const RETRYABLE_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
]);

/**
 * Unique violations on these constraints can only be produced by a concurrent
 * request racing us between our existence check and our insert. Re-running
 * the transaction turns them into the correct domain outcome (an idempotent
 * replay or a "transaction already reversed" error).
 */
const RACE_PRONE_CONSTRAINTS = new Set([
  'idempotency_keys_pkey',
  'transactions_reverses_transaction_id_key',
]);

/** Raised by repositories when an optimistic version check matches no row. */
export class OptimisticLockError extends Error {
  constructor(readonly accountId: string) {
    super(`Account ${accountId} was modified concurrently`);
    this.name = 'OptimisticLockError';
  }
}

interface PgLikeError {
  code?: unknown;
  constraint?: unknown;
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof OptimisticLockError) {
    return true;
  }
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { code, constraint } = error as PgLikeError;
  if (typeof code !== 'string') {
    return false;
  }
  return (
    RETRYABLE_SQLSTATES.has(code) ||
    (code === '23505' && typeof constraint === 'string' && RACE_PRONE_CONSTRAINTS.has(constraint))
  );
}

export interface RetryOptions {
  readonly maxAttempts: number;
  /** Base delay for exponential backoff with full jitter. */
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

/**
 * Runs `work` in a SERIALIZABLE transaction, retrying the whole unit of work
 * when Postgres aborts it because of a conflicting concurrent transaction.
 *
 * `work` must be side-effect free outside the database: it may run several
 * times, and only the final successful attempt's writes are committed.
 */
export async function withSerializableRetry<T>(
  db: Db,
  work: (tx: Tx) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const baseDelayMs = options.baseDelayMs ?? 5;
  const maxDelayMs = options.maxDelayMs ?? 250;

  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().setIsolationLevel('serializable').execute(work);
    } catch (error) {
      if (!isTransientError(error)) {
        throw error;
      }
      if (attempt >= options.maxAttempts) {
        throw new ConcurrencyConflictError(attempt);
      }
      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.round(Math.random() * ceiling);
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}
