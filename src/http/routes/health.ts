import { sql } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/database.js';
import { HealthResponse } from '../schemas.js';

export interface HealthRoutesOptions {
  readonly db: Db;
  readonly isShuttingDown: () => boolean;
}

export const healthRoutes: FastifyPluginAsyncZod<HealthRoutesOptions> = async (
  app,
  { db, isShuttingDown },
) => {
  /** Liveness: the process is up and the event loop is responsive. */
  app.get('/healthz', {
    logLevel: 'warn',
    schema: { tags: ['ops'], response: { 200: HealthResponse } },
    handler: async () => ({ status: 'ok' }),
  });

  /**
   * Readiness: we can serve traffic. Fails while draining during shutdown so
   * load balancers stop routing to this instance, and when the DB is down.
   */
  app.get('/readyz', {
    logLevel: 'warn',
    schema: { tags: ['ops'], response: { 200: HealthResponse, 503: HealthResponse } },
    handler: async (request, reply) => {
      if (isShuttingDown()) {
        return reply.code(503).send({ status: 'shutting-down' });
      }
      try {
        await sql`select 1`.execute(db);
        return { status: 'ready' };
      } catch (error) {
        request.log.warn({ err: error }, 'readiness check failed');
        return reply.code(503).send({ status: 'database-unavailable' });
      }
    },
  });
};
