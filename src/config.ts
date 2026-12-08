import { z } from 'zod';

const booleanFromEnv = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * `postgres://...` for a real server. `pglite:memory` or `pglite:<dir>`
   * runs an embedded Postgres (WASM) for local development without Docker.
   */
  DATABASE_URL: z
    .string()
    .min(1)
    .refine((url) => /^(postgres|postgresql|pglite):/.test(url), {
      message: 'must start with postgres://, postgresql:// or pglite:',
    }),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  MIGRATE_ON_START: booleanFromEnv.default(false),
  /** Upper bound on attempts for a SERIALIZABLE transaction that keeps conflicting. */
  TX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  /**
   * How long a stored idempotency key blocks duplicates. After this the key may
   * be reused for a new request, and the purge job deletes it. 0 disables expiry.
   */
  IDEMPOTENCY_KEY_TTL_HOURS: z.coerce.number().int().min(0).max(8_760).default(24),
  /** Rows deleted per statement by `npm run purge:idempotency-keys`. */
  IDEMPOTENCY_PURGE_BATCH_SIZE: z.coerce.number().int().min(1).max(100_000).default(1_000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
});

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(issues: string[]) {
    super(`Invalid configuration:\n  ${issues.join('\n  ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  return result.data;
}
