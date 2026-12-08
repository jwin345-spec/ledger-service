import { randomUUID } from 'node:crypto';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from 'fastify';
import {
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import type { Db } from './db/database.js';
import { registerProblemHandlers } from './http/problem.js';
import { accountRoutes } from './http/routes/accounts.js';
import { healthRoutes } from './http/routes/health.js';
import { transactionRoutes } from './http/routes/transactions.js';
import { AccountService } from './services/account-service.js';
import { TransactionService } from './services/transaction-service.js';

export const REQUEST_ID_HEADER = 'x-request-id';
const INCOMING_REQUEST_ID = /^[\w.:-]{1,128}$/;

export interface AppOptions {
  readonly db: Db;
  /** A pino instance; logging is disabled when omitted (tests). */
  readonly logger?: FastifyBaseLogger;
  readonly maxTransactionAttempts?: number;
  /** Idempotency key lifetime; defaults to 24. 0 keeps keys forever. */
  readonly idempotencyKeyTtlHours?: number;
  readonly isShuttingDown?: () => boolean;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    ...(options.logger ? { loggerInstance: options.logger } : { logger: false }),
    // Propagate a caller-supplied request id when it looks sane, otherwise mint one.
    genReqId: (request) => {
      const incoming = request.headers[REQUEST_ID_HEADER];
      return typeof incoming === 'string' && INCOMING_REQUEST_ID.test(incoming)
        ? incoming
        : randomUUID();
    },
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    bodyLimit: 256 * 1024,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerProblemHandlers(app);

  app.addHook('onRequest', async (request, reply) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
  });

  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'ledger-service',
        description:
          'Double-entry ledger API. Amounts are integer minor units encoded as strings. ' +
          'Errors use RFC 7807 problem+json.',
        version: '1.0.0',
      },
      tags: [
        { name: 'accounts', description: 'Accounts, balances and statements' },
        { name: 'transactions', description: 'Posting and reversing transactions' },
        { name: 'ops', description: 'Health probes' },
      ],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  await app.register(fastifySwaggerUi, { routePrefix: '/docs' });

  const accounts = new AccountService(options.db);
  const transactions = new TransactionService(options.db, {
    maxAttempts: options.maxTransactionAttempts ?? 8,
    idempotencyKeyTtlSeconds: (options.idempotencyKeyTtlHours ?? 24) * 3_600,
    logger: app.log,
  });

  await app.register(healthRoutes, {
    db: options.db,
    isShuttingDown: options.isShuttingDown ?? (() => false),
  });
  await app.register(accountRoutes, { accounts });
  await app.register(transactionRoutes, { transactions });

  return app;
}
