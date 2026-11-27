import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AccountService } from '../../services/account-service.js';
import {
  AccountPageResponse,
  AccountResponse,
  BalanceQuery,
  BalanceResponse,
  CreateAccountBody,
  EntryPageResponse,
  IdParams,
  PageQuery,
  ProblemResponse,
} from '../schemas.js';

export interface AccountRoutesOptions {
  readonly accounts: AccountService;
}

export const accountRoutes: FastifyPluginAsyncZod<AccountRoutesOptions> = async (
  app,
  { accounts },
) => {
  app.post('/accounts', {
    schema: {
      tags: ['accounts'],
      summary: 'Open an account',
      body: CreateAccountBody,
      response: { 201: AccountResponse, 400: ProblemResponse },
    },
    handler: async (request, reply) => reply.code(201).send(await accounts.create(request.body)),
  });

  app.get('/accounts', {
    schema: {
      tags: ['accounts'],
      summary: 'List accounts (oldest first)',
      querystring: PageQuery,
      response: { 200: AccountPageResponse, 400: ProblemResponse },
    },
    handler: async (request) =>
      accounts.list({ limit: request.query.limit, after: request.query.cursor }),
  });

  app.get('/accounts/:id', {
    schema: {
      tags: ['accounts'],
      summary: 'Fetch an account',
      params: IdParams,
      response: { 200: AccountResponse, 400: ProblemResponse, 404: ProblemResponse },
    },
    handler: async (request) => accounts.get(request.params.id),
  });

  app.get('/accounts/:id/balance', {
    schema: {
      tags: ['accounts'],
      summary: 'Current or point-in-time balance',
      params: IdParams,
      querystring: BalanceQuery,
      response: { 200: BalanceResponse, 400: ProblemResponse, 404: ProblemResponse },
    },
    handler: async (request) => accounts.balance(request.params.id, request.query.asOf),
  });

  app.get('/accounts/:id/entries', {
    schema: {
      tags: ['accounts'],
      summary: 'Account statement: entries, newest first, cursor-paginated',
      params: IdParams,
      querystring: PageQuery,
      response: { 200: EntryPageResponse, 400: ProblemResponse, 404: ProblemResponse },
    },
    handler: async (request) =>
      accounts.entries(request.params.id, {
        limit: request.query.limit,
        after: request.query.cursor,
      }),
  });
};
