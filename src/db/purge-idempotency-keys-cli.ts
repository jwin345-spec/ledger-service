import pino from 'pino';
import { loadConfig } from '../config.js';
import { purgeExpiredIdempotencyKeys } from '../repositories/idempotency-repository.js';
import { createDatabase } from './database.js';

/**
 * Deletes idempotency keys older than IDEMPOTENCY_KEY_TTL_HOURS. Meant to run
 * on a schedule (cron, Kubernetes CronJob) next to the service. It is safe to
 * run concurrently with traffic: the API already ignores expired keys, so the
 * purge only reclaims space and never changes request outcomes.
 */
const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, name: 'purge-idempotency-keys' });

if (config.IDEMPOTENCY_KEY_TTL_HOURS === 0) {
  logger.info('IDEMPOTENCY_KEY_TTL_HOURS is 0 (keys never expire); nothing to purge');
} else {
  const db = await createDatabase({
    url: config.DATABASE_URL,
    poolMax: 1,
    statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
  });
  const startedAt = performance.now();
  try {
    const deleted = await purgeExpiredIdempotencyKeys(db, {
      ttlSeconds: config.IDEMPOTENCY_KEY_TTL_HOURS * 3_600,
      batchSize: config.IDEMPOTENCY_PURGE_BATCH_SIZE,
    });
    logger.info(
      {
        deleted,
        ttlHours: config.IDEMPOTENCY_KEY_TTL_HOURS,
        durationMs: Math.round(performance.now() - startedAt),
      },
      'purged expired idempotency keys',
    );
  } catch (error) {
    logger.error({ err: error }, 'idempotency key purge failed');
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}
