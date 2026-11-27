import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import { DomainError, type DomainErrorCode } from '../domain/errors.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

interface ProblemInit {
  readonly status: number;
  readonly type?: string;
  readonly title?: string;
  readonly detail?: string;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

const DOMAIN_ERROR_STATUS: Record<DomainErrorCode, number> = {
  'invalid-transaction': 422,
  'unbalanced-transaction': 422,
  'currency-mismatch': 422,
  'insufficient-funds': 422,
  'account-not-found': 404,
  'transaction-not-found': 404,
  'transaction-already-reversed': 409,
  'reversal-not-reversible': 409,
  'idempotency-key-reused': 409,
  'concurrency-conflict': 503,
};

const DOMAIN_ERROR_TITLE: Record<DomainErrorCode, string> = {
  'invalid-transaction': 'Invalid transaction',
  'unbalanced-transaction': 'Transaction does not balance',
  'currency-mismatch': 'Currency mismatch',
  'insufficient-funds': 'Insufficient funds',
  'account-not-found': 'Account not found',
  'transaction-not-found': 'Transaction not found',
  'transaction-already-reversed': 'Transaction already reversed',
  'reversal-not-reversible': 'Reversals cannot be reversed',
  'idempotency-key-reused': 'Idempotency key reused with a different request',
  'concurrency-conflict': 'Concurrent modification',
};

/**
 * Problem type URIs are relative references (RFC 7807 §3.1 allows this);
 * they are stable identifiers clients can switch on.
 */
export function problemType(code: string): string {
  return `/problems/${code}`;
}

export function sendProblem(
  reply: FastifyReply,
  request: FastifyRequest,
  problem: ProblemInit,
): FastifyReply {
  return reply
    .code(problem.status)
    .type(PROBLEM_CONTENT_TYPE)
    .send({
      type: problem.type ?? 'about:blank',
      title: problem.title ?? STATUS_CODES[problem.status] ?? 'Error',
      status: problem.status,
      ...(problem.detail === undefined ? {} : { detail: problem.detail }),
      instance: request.url,
      requestId: request.id,
      ...problem.extensions,
    });
}

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) =>
    sendProblem(reply, request, {
      status: 404,
      detail: `Route ${request.method} ${request.url.split('?')[0]} does not exist`,
    }),
  );

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      return sendProblem(reply, request, {
        status: 400,
        type: problemType('validation-error'),
        title: 'Request validation failed',
        detail: 'One or more request fields are invalid',
        extensions: {
          errors: error.validation.map((issue) => ({
            location: error.validationContext,
            path: issue.instancePath,
            message: issue.message,
          })),
        },
      });
    }

    if (error instanceof DomainError) {
      const status = DOMAIN_ERROR_STATUS[error.code];
      if (status === 503) {
        void reply.header('retry-after', '1');
      }
      request.log.info({ code: error.code, details: error.details }, error.message);
      return sendProblem(reply, request, {
        status,
        type: problemType(error.code),
        title: DOMAIN_ERROR_TITLE[error.code],
        detail: error.message,
        extensions: error.details,
      });
    }

    if (isResponseSerializationError(error)) {
      request.log.error({ err: error, issues: error.cause.issues }, 'response failed schema');
      return sendProblem(reply, request, { status: 500 });
    }

    // Framework-level client errors: malformed JSON, oversized body, wrong
    // content type, ... Their messages are safe to expose.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return sendProblem(reply, request, { status: error.statusCode, detail: error.message });
    }

    request.log.error({ err: error }, 'unhandled error');
    return sendProblem(reply, request, {
      status: 500,
      detail: 'An unexpected error occurred; quote the requestId when reporting it',
    });
  });
}
