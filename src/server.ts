import pino from 'pino';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { migrateToLatest } from './db/migrator.js';

const config = loadConfig();

const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'ledger-service' },
  redact: ['req.headers.authorization', 'req.headers.cookie'],
  ...(config.NODE_ENV === 'development'
    ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss.l' } } }
    : {}),
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  process.exit(1);
});

const db = await createDatabase({
  url: config.DATABASE_URL,
  poolMax: config.DATABASE_POOL_MAX,
  statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
  onPoolError: (error) => logger.error({ err: error }, 'idle database client error'),
});

if (config.MIGRATE_ON_START) {
  const { results = [] } = await migrateToLatest(db);
  logger.info({ applied: results.map((r) => r.migrationName) }, 'migrations complete');
}

let shuttingDown = false;
const app = await buildApp({
  db,
  logger,
  maxTransactionAttempts: config.TX_MAX_ATTEMPTS,
  idempotencyKeyTtlHours: config.IDEMPOTENCY_KEY_TTL_HOURS,
  isShuttingDown: () => shuttingDown,
});

/**
 * Graceful shutdown: flip readiness to 503, stop accepting connections, let
 * in-flight requests finish (Fastify's close waits for them), then release
 * the connection pool. A hard deadline guarantees the process exits even if
 * something hangs.
 */
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');

  const deadline = setTimeout(() => {
    logger.error({ timeoutMs: config.SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out; forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  deadline.unref();

  try {
    await app.close();
    await db.destroy();
    logger.info('shutdown complete');
  } catch (error) {
    logger.error({ err: error }, 'error during shutdown');
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, (received) => void shutdown(received));
}

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  logger.fatal({ err: error }, 'failed to start');
  await db.destroy();
  process.exit(1);
}
