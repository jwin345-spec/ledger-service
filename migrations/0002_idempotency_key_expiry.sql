-- Idempotency keys expire after a TTL (IDEMPOTENCY_KEY_TTL_HOURS) and are
-- removed by `npm run purge:idempotency-keys`. The purge job deletes the
-- oldest rows first in bounded batches, so it needs to find them by age
-- without scanning the whole table.

CREATE INDEX idempotency_keys_created_at_idx ON idempotency_keys (created_at);
