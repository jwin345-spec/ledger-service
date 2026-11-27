import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createDatabase, type Db } from '../../src/db/database.js';
import { migrateToLatest } from '../../src/db/migrator.js';

export interface TestDatabase {
  readonly db: Db;
  readonly backend: 'pglite' | 'postgres';
  destroy(): Promise<void>;
}

/**
 * Creates an isolated, fully migrated database.
 *
 * By default this is an in-memory PGlite instance, so the suite needs no
 * Docker. When TEST_DATABASE_URL points at a real Postgres server (as in CI),
 * each call gets its own throwaway schema on that server instead, which is
 * what exercises genuine concurrent SERIALIZABLE conflicts.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const db = await createDatabase({ url: 'pglite:memory' });
    await migrateToLatest(db);
    return { db, backend: 'pglite', destroy: () => db.destroy() };
  }

  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = await createDatabase({ url, poolMax: 1 });
  await sql`create schema ${sql.id(schema)}`.execute(admin);

  const db = await createDatabase({ url, poolMax: 20, searchPath: schema });
  await migrateToLatest(db, { schema });

  return {
    db,
    backend: 'postgres',
    destroy: async () => {
      await db.destroy();
      await sql`drop schema ${sql.id(schema)} cascade`.execute(admin);
      await admin.destroy();
    },
  };
}
