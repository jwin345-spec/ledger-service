import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { TransactionService } from '../../services/transaction-service.js';
import {
  CreateTransactionBody,
  IdParams,
  IdempotencyHeaders,
  ProblemResponse,
  ReverseTransactionBody,
  TransactionResponse,
} from '../schemas.js';

export interface TransactionRoutesOptions {
  readonly transactions: TransactionService;
}

export const IDEMPOTENT_REPLAY_HEADER = 'idempotent-replayed';

export const transactionRoutes: FastifyPluginAsyncZod<TransactionRoutesOptions> = async (
  app,
  { transactions },
) => {
  app.post('/transactions', {
    schema: {
      tags: ['transactions'],
      summary: 'Post a balanced transaction',
      description:
        'Requires an `Idempotency-Key` header. Retrying with the same key and body returns the ' +
        'original response (with `Idempotent-Replayed: true`); the same key with a different ' +
        'body is rejected with 409.',
      headers: IdempotencyHeaders,
      body: CreateTransactionBody,
      response: {
        201: TransactionResponse,
        400: ProblemResponse,
        404: ProblemResponse,
        409: ProblemResponse,
        422: ProblemResponse,
        503: ProblemResponse,
      },
    },
    handler: async (request, reply) => {
      const result = await transactions.post(request.body, request.headers['idempotency-key']);
      if (result.replayed) {
        void reply.header(IDEMPOTENT_REPLAY_HEADER, 'true');
      }
      // A replayed body was produced by this same schema when first stored, and
      // only successful (201) responses are ever recorded.
      return reply.code(result.status as 201).send(result.body as never);
    },
  });

  app.get('/transactions/:id', {
    schema: {
      tags: ['transactions'],
      summary: 'Fetch a transaction with its entries',
      params: IdParams,
      response: { 200: TransactionResponse, 400: ProblemResponse, 404: ProblemResponse },
    },
    handler: async (request) => transactions.get(request.params.id),
  });

  app.post('/transactions/:id/reverse', {
    schema: {
      tags: ['transactions'],
      summary: 'Reverse a transaction by posting its mirror image',
      params: IdParams,
      body: ReverseTransactionBody,
      response: {
        201: TransactionResponse,
        400: ProblemResponse,
        404: ProblemResponse,
        409: ProblemResponse,
        422: ProblemResponse,
        503: ProblemResponse,
      },
    },
    handler: async (request, reply) =>
      reply
        .code(201)
        .send(
          await transactions.reverse(request.params.id, { description: request.body?.description }),
        ),
  });
};
