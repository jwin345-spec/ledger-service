import {
  IdempotencyKeyReusedError,
  TransactionAlreadyReversedError,
  TransactionNotFoundError,
} from '../domain/errors.js';
import { type EntryInput, planPosting, reversalEntries } from '../domain/transaction.js';
import type { Db } from '../db/database.js';
import { type Tx, withSerializableRetry } from '../db/serializable.js';
import { fingerprint } from '../lib/fingerprint.js';
import { uuidv7 } from '../lib/uuidv7.js';
import * as accounts from '../repositories/account-repository.js';
import * as idempotency from '../repositories/idempotency-repository.js';
import * as transactions from '../repositories/transaction-repository.js';
import { type TransactionDto, toTransactionDto } from './dto.js';

export interface PostTransactionCommand {
  readonly description: string;
  readonly entries: readonly EntryInput[];
}

export interface ReverseTransactionCommand {
  readonly description?: string | undefined;
}

export type PostTransactionResult =
  | { readonly replayed: false; readonly status: 201; readonly body: TransactionDto }
  | { readonly replayed: true; readonly status: number; readonly body: unknown };

/** The slice of a pino-compatible logger the service needs. */
export interface ServiceLogger {
  debug(context: object, message: string): void;
}

export interface TransactionServiceOptions {
  readonly maxAttempts: number;
  /**
   * How long an idempotency key protects against duplicates. After this, the
   * same key is accepted as a brand-new request. 0 or omitted: never expires.
   */
  readonly idempotencyKeyTtlSeconds?: number | undefined;
  readonly logger?: ServiceLogger | undefined;
}

export class TransactionService {
  readonly #db: Db;
  readonly #options: TransactionServiceOptions;

  constructor(db: Db, options: TransactionServiceOptions) {
    this.#db = db;
    this.#options = options;
  }

  /**
   * Posts a balanced transaction exactly once per idempotency key.
   *
   * The key lookup, the posting and the recording of the response all happen
   * in one SERIALIZABLE database transaction, so there is no window in which
   * a crash could leave money moved without the key recorded (or vice versa).
   * Two concurrent requests with the same key race on the key's primary key;
   * the loser is retried and then observes the winner's stored response.
   *
   * Only successful responses are stored. A request rejected by business
   * rules leaves no trace, so the client may retry it with the same key once
   * the condition (e.g. insufficient funds) has changed.
   *
   * A key older than the configured TTL is treated as never used: its row is
   * deleted and replaced in the same transaction as the new posting.
   */
  async post(
    command: PostTransactionCommand,
    idempotencyKey: string,
  ): Promise<PostTransactionResult> {
    const requestHash = fingerprint(command);

    return this.#serializable(async (tx): Promise<PostTransactionResult> => {
      const stored = await idempotency.findIdempotencyKey(
        tx,
        idempotencyKey,
        this.#options.idempotencyKeyTtlSeconds ?? 0,
      );
      if (stored?.expired) {
        this.#options.logger?.debug(
          { idempotencyKey },
          'idempotency key expired; treating request as new',
        );
        await idempotency.deleteIdempotencyKey(tx, idempotencyKey);
      } else if (stored) {
        if (stored.requestHash !== requestHash) {
          throw new IdempotencyKeyReusedError(idempotencyKey);
        }
        return { replayed: true, status: stored.status, body: stored.body };
      }

      const transaction = await this.#postEntries(tx, {
        description: command.description,
        entries: command.entries,
        reversesTransactionId: null,
      });
      const body = toTransactionDto(transaction, null);
      await idempotency.insertIdempotencyKey(tx, idempotencyKey, {
        requestHash,
        status: 201,
        body,
      });
      return { replayed: false, status: 201, body };
    });
  }

  async get(id: string): Promise<TransactionDto> {
    const transaction = await transactions.findTransactionById(this.#db, id);
    if (!transaction) {
      throw new TransactionNotFoundError(id);
    }
    const reversedBy = await transactions.findReversalId(this.#db, id);
    return toTransactionDto(transaction, reversedBy);
  }

  /**
   * Corrects a posted transaction by appending its mirror image. The original
   * entries are never touched. A transaction can be reversed at most once
   * (also guaranteed by a UNIQUE constraint), and reversals themselves are not
   * reversible: re-applying a movement is a new business event.
   */
  async reverse(id: string, command: ReverseTransactionCommand): Promise<TransactionDto> {
    return this.#serializable(async (tx) => {
      const original = await transactions.findTransactionById(tx, id);
      if (!original) {
        throw new TransactionNotFoundError(id);
      }
      const entries = reversalEntries(original);
      const existingReversal = await transactions.findReversalId(tx, id);
      if (existingReversal !== null) {
        throw new TransactionAlreadyReversedError(id, existingReversal);
      }

      const reversal = await this.#postEntries(tx, {
        description: command.description ?? `Reversal of ${id}`,
        entries,
        reversesTransactionId: id,
      });
      return toTransactionDto(reversal, null);
    });
  }

  async #postEntries(
    tx: Tx,
    input: {
      description: string;
      entries: readonly EntryInput[];
      reversesTransactionId: string | null;
    },
  ) {
    const touched = await accounts.findAccountsByIds(
      tx,
      input.entries.map((entry) => entry.accountId),
    );
    const changes = planPosting(input.entries, touched);
    const transaction = await transactions.insertTransaction(tx, { id: uuidv7(), ...input });
    await accounts.applyBalanceChanges(tx, changes);
    return transaction;
  }

  #serializable<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return withSerializableRetry(this.#db, work, {
      maxAttempts: this.#options.maxAttempts,
      onRetry: ({ attempt, delayMs, error }) => {
        this.#options.logger?.debug(
          { attempt, delayMs, err: error },
          'retrying transaction after serialization conflict',
        );
      },
    });
  }
}
