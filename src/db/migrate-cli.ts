import pino from 'pino';
import { loadConfig } from '../config.js';
import { createDatabase } from './database.js';
import { migrateToLatest } from './migrator.js';

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, name: 'migrate' });
const db = await createDatabase({ url: config.DATABASE_URL });

try {
  const { results = [] } = await migrateToLatest(db);
  for (const result of results) {
    logger.info({ migration: result.migrationName, status: result.status }, 'migration');
  }
  logger.info({ applied: results.length }, 'database is up to date');
} catch (error) {
  logger.error({ err: error }, 'migration failed');
  process.exitCode = 1;
} finally {
  await db.destroy();
}
