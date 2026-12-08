import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Db } from '../../src/db/database.js';
import type { AccountDto, TransactionDto } from '../../src/services/dto.js';
import { createTestDatabase, type TestDatabase } from './database.js';

export interface TestContext {
  readonly app: FastifyInstance;
  readonly db: Db;
  readonly backend: TestDatabase['backend'];
  close(): Promise<void>;
}

export async function createTestContext(
  options: { maxTransactionAttempts?: number; idempotencyKeyTtlHours?: number } = {},
): Promise<TestContext> {
  const database = await createTestDatabase();
  const app = await buildApp({
    db: database.db,
    maxTransactionAttempts: options.maxTransactionAttempts ?? 25,
    ...(options.idempotencyKeyTtlHours === undefined
      ? {}
      : { idempotencyKeyTtlHours: options.idempotencyKeyTtlHours }),
  });
  await app.ready();
  return {
    app,
    db: database.db,
    backend: database.backend,
    close: async () => {
      await app.close();
      await database.destroy();
    },
  };
}

export interface AccountInput {
  name?: string;
  type: AccountDto['type'];
  currency?: string;
  allowNegativeBalance?: boolean;
}

export async function createAccount(
  app: FastifyInstance,
  input: AccountInput,
): Promise<AccountDto> {
  const response = await app.inject({
    method: 'POST',
    url: '/accounts',
    payload: { name: input.name ?? `${input.type} account`, currency: 'EUR', ...input },
  });
  if (response.statusCode !== 201) {
    throw new Error(`createAccount failed: ${response.statusCode} ${response.body}`);
  }
  return response.json<AccountDto>();
}

export interface EntrySpec {
  accountId: string;
  direction: 'debit' | 'credit';
  amount: string | bigint | number;
  currency?: string;
}

export function postTransaction(
  app: FastifyInstance,
  entries: EntrySpec[],
  options: { idempotencyKey?: string; description?: string } = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/transactions',
    headers: { 'idempotency-key': options.idempotencyKey ?? randomUUID() },
    payload: {
      description: options.description ?? 'test transaction',
      entries: entries.map((entry) => ({
        accountId: entry.accountId,
        direction: entry.direction,
        amount: entry.amount.toString(),
        currency: entry.currency ?? 'EUR',
      })),
    },
  });
}

/** Moves `amount` from `from` to `to` with a debit/credit pair. */
export function transfer(
  app: FastifyInstance,
  debit: string,
  credit: string,
  amount: string | bigint | number,
  options: { idempotencyKey?: string; currency?: string } = {},
): Promise<LightMyRequestResponse> {
  const currency = options.currency ?? 'EUR';
  return postTransaction(
    app,
    [
      { accountId: debit, direction: 'debit', amount, currency },
      { accountId: credit, direction: 'credit', amount, currency },
    ],
    options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey },
  );
}

export async function expectTransaction(response: LightMyRequestResponse): Promise<TransactionDto> {
  if (response.statusCode !== 201) {
    throw new Error(`expected 201, got ${response.statusCode}: ${response.body}`);
  }
  return response.json<TransactionDto>();
}

export async function balanceOf(app: FastifyInstance, accountId: string): Promise<bigint> {
  const response = await app.inject({ method: 'GET', url: `/accounts/${accountId}/balance` });
  return BigInt(response.json<{ balance: string }>().balance);
}
