import { mkdir } from 'node:fs/promises';
import { CamelCasePlugin, type Dialect, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.js';

export type Db = Kysely<Database>;

export interface DatabaseOptions {
  /** `postgres://...`, `pglite:memory` or `pglite:<data directory>`. */
  readonly url: string;
  readonly poolMax?: number;
  readonly statementTimeoutMs?: number;
  /** Overrides search_path; used to isolate test runs in their own schema. */
  readonly searchPath?: string;
  readonly onPoolError?: (error: Error) => void;
}

const INT8_OID = 20;

/**
 * node-postgres returns BIGINT as strings by default (JS numbers lose
 * precision above 2^53). We parse them straight into bigint instead, scoped to
 * this pool rather than mutating pg's global type registry.
 */
const parseInt8 = (value: string): bigint => BigInt(value);

const pgTypes = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === INT8_OID
      ? parseInt8
      : (pg.types.getTypeParser(
          oid,
          format ?? 'text',
        ) as unknown)) as typeof pg.types.getTypeParser,
};

function createPostgresDialect(options: DatabaseOptions): Dialect {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax ?? 10,
    types: pgTypes,
    ...(options.statementTimeoutMs === undefined
      ? {}
      : { statement_timeout: options.statementTimeoutMs }),
    ...(options.searchPath === undefined
      ? {}
      : { options: `-c search_path=${options.searchPath}` }),
  });
  pool.on('error', (error) => options.onPoolError?.(error));
  return new PostgresDialect({ pool });
}

async function createPGliteDialect(url: string): Promise<Dialect> {
  const { PGlite } = await import('@electric-sql/pglite').catch(() => {
    throw new Error(
      'DATABASE_URL uses pglite: but @electric-sql/pglite is not installed (it is a dev dependency).',
    );
  });
  const { PGliteDialect } = await import('./pglite-dialect.js');
  const location = url.slice('pglite:'.length);
  const inMemory = location === 'memory' || location === '';
  if (!inMemory) {
    await mkdir(location, { recursive: true });
  }
  const client = new PGlite({
    ...(inMemory ? {} : { dataDir: location }),
    parsers: { [INT8_OID]: parseInt8 },
  });
  return new PGliteDialect(client);
}

export async function createDatabase(options: DatabaseOptions): Promise<Db> {
  const dialect = options.url.startsWith('pglite:')
    ? await createPGliteDialect(options.url)
    : createPostgresDialect(options);
  return new Kysely<Database>({ dialect, plugins: [new CamelCasePlugin()] });
}
