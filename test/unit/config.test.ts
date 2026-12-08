import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://localhost/ledger' });
    expect(config).toMatchObject({
      NODE_ENV: 'production',
      PORT: 3000,
      HOST: '0.0.0.0',
      MIGRATE_ON_START: false,
      TX_MAX_ATTEMPTS: 8,
      IDEMPOTENCY_KEY_TTL_HOURS: 24,
      IDEMPOTENCY_PURGE_BATCH_SIZE: 1000,
    });
  });

  it('coerces numbers and booleans from strings', () => {
    const config = loadConfig({
      DATABASE_URL: 'pglite:memory',
      PORT: '8080',
      MIGRATE_ON_START: 'true',
    });
    expect(config.PORT).toBe(8080);
    expect(config.MIGRATE_ON_START).toBe(true);
  });

  it('reports every invalid variable at once', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://nope', PORT: 'abc' })).toThrow(ConfigError);
    try {
      loadConfig({ DATABASE_URL: 'mysql://nope', PORT: 'abc' });
    } catch (error) {
      expect((error as Error).message).toMatch(/DATABASE_URL/);
      expect((error as Error).message).toMatch(/PORT/);
    }
  });

  it('allows disabling idempotency key expiry but rejects a negative TTL', () => {
    expect(
      loadConfig({ DATABASE_URL: 'pglite:memory', IDEMPOTENCY_KEY_TTL_HOURS: '0' })
        .IDEMPOTENCY_KEY_TTL_HOURS,
    ).toBe(0);
    expect(() =>
      loadConfig({ DATABASE_URL: 'pglite:memory', IDEMPOTENCY_KEY_TTL_HOURS: '-1' }),
    ).toThrow(/IDEMPOTENCY_KEY_TTL_HOURS/);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});
