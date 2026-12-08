# ledger-service

A double-entry accounting ledger exposed as an HTTP API. It is the kind of internal
service a fintech puts behind wallets, payouts and fee collection: every movement
of money is a balanced transaction, balances are exact integers, writes are
idempotent, and concurrent writers cannot overdraw an account.

Built with TypeScript (strict, ESM), Fastify, Zod, Kysely and PostgreSQL.

[![CI](https://github.com/jwin345-spec/ledger-service/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

## The problem

"Store a balance per user and add or subtract from it" stops working once real
money is involved:

- **There is no audit trail.** A balance column only tells you the current number.
  It cannot tell you how it got there, or what it was last Tuesday.
- **Money leaks.** If one side of a transfer is written and the other is not, the
  system silently creates or destroys money.
- **Rounding.** `0.1 + 0.2 !== 0.3`. Float balances drift.
- **Retries double-charge.** A client that times out and retries moves the money
  twice.
- **Races overdraw.** Two concurrent withdrawals both see enough funds.

This service addresses each of those, and each guarantee is backed by a test.

## Quick start

Requirements: Node.js 22.12+ (developed on 24) and npm. Docker is optional.

```bash
npm ci
cp .env.example .env    # uses embedded Postgres (PGlite) in ./.data, so no Docker needed
npm run migrate
npm run dev             # http://127.0.0.1:3000, API docs at http://127.0.0.1:3000/docs
```

With a real PostgreSQL 17 via Docker:

```bash
docker compose up --build   # postgres -> one-shot migrate -> app on :3000
```

Quality gates (the same ones CI runs):

```bash
npm run lint        # eslint (type-aware) + prettier --check
npm run typecheck
npm test            # unit, property-based and HTTP integration tests
npm run build
```

`npm test` runs against in-memory PGlite. To run the suite against a real server
(this is what exercises genuine serialization conflicts), point it at a database.
Each test file gets its own throwaway schema:

```bash
TEST_DATABASE_URL=postgres://ledger:ledger@localhost:5432/ledger npm test
```

## API

| Method | Path                                   | Purpose                                                                                                                   |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/accounts`                            | Open an account                                                                                                           |
| `GET`  | `/accounts`                            | List accounts (cursor-paginated)                                                                                          |
| `GET`  | `/accounts/:id`                        | Fetch an account (includes current balance)                                                                               |
| `GET`  | `/accounts/:id/balance?asOf=`          | Current or point-in-time balance                                                                                          |
| `GET`  | `/accounts/:id/entries?limit=&cursor=` | Statement, newest first, cursor-paginated                                                                                 |
| `POST` | `/transactions`                        | Post a balanced transaction (`Idempotency-Key` required)                                                                  |
| `GET`  | `/transactions/:id`                    | Fetch a transaction with its entries                                                                                      |
| `POST` | `/transactions/:id/reverse`            | Reverse a transaction by posting its mirror image                                                                         |
| `GET`  | `/healthz`, `/readyz`                  | Liveness and readiness probes                                                                                             |
| `GET`  | `/docs`                                | Swagger UI. The OpenAPI 3.1 document is at `/docs/json` and is generated from the same Zod schemas that validate requests |

Amounts are **integer minor units encoded as strings** (`"1250"` is EUR 12.50).
Errors are [RFC 7807](https://www.rfc-editor.org/rfc/rfc7807) `application/problem+json`.

### Walkthrough

```bash
API=http://127.0.0.1:3000

# A settlement bank account (asset, may go negative) and a customer wallet (liability).
BANK=$(curl -s -X POST $API/accounts -H 'content-type: application/json' \
  -d '{"name":"Settlement bank","type":"asset","currency":"EUR","allowNegativeBalance":true}' | jq -r .id)
ALICE=$(curl -s -X POST $API/accounts -H 'content-type: application/json' \
  -d '{"name":"Alice wallet","type":"liability","currency":"EUR"}' | jq -r .id)
FEES=$(curl -s -X POST $API/accounts -H 'content-type: application/json' \
  -d '{"name":"Fee revenue","type":"revenue","currency":"EUR"}' | jq -r .id)

# Alice tops up EUR 50.00: cash arrives at the bank (debit asset) and we owe Alice (credit liability).
curl -s -X POST $API/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: topup-7f3a' \
  -d "{\"description\":\"Card top-up\",\"entries\":[
        {\"accountId\":\"$BANK\", \"direction\":\"debit\", \"amount\":\"5000\",\"currency\":\"EUR\"},
        {\"accountId\":\"$ALICE\",\"direction\":\"credit\",\"amount\":\"5000\",\"currency\":\"EUR\"}]}"
```

```json
{
  "id": "01a10994-0931-7235-baff-2cba0acf243d",
  "description": "Card top-up",
  "postedAt": "2026-10-05T01:00:59.052Z",
  "reversesTransactionId": null,
  "reversedByTransactionId": null,
  "entries": [
    {
      "id": "01a10994-0935-7472-…",
      "accountId": "…",
      "direction": "debit",
      "amount": "5000",
      "currency": "EUR"
    },
    {
      "id": "01a10994-0935-7473-…",
      "accountId": "…",
      "direction": "credit",
      "amount": "5000",
      "currency": "EUR"
    }
  ]
}
```

```bash
# Retrying the exact same request is safe: same body back, header Idempotent-Replayed: true.
# Reusing the key with a different body returns 409 /problems/idempotency-key-reused.

# Alice pays out EUR 20.00 with a EUR 0.50 fee: one transaction, three legs.
curl -s -X POST $API/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: payout-91c2' \
  -d "{\"description\":\"Payout\",\"entries\":[
        {\"accountId\":\"$ALICE\",\"direction\":\"debit\", \"amount\":\"2050\",\"currency\":\"EUR\"},
        {\"accountId\":\"$BANK\", \"direction\":\"credit\",\"amount\":\"2000\",\"currency\":\"EUR\"},
        {\"accountId\":\"$FEES\", \"direction\":\"credit\",\"amount\":\"50\",  \"currency\":\"EUR\"}]}"

curl -s $API/accounts/$ALICE/balance
# {"accountId":"…","currency":"EUR","balance":"2950","asOf":null}

curl -s "$API/accounts/$ALICE/balance?asOf=2026-10-05T01:00:59.052Z"
# balance recomputed from entries posted at or before that instant

curl -s "$API/accounts/$ALICE/entries?limit=20"
# {"data":[...], "nextCursor":"eyJpZCI6..."}; pass nextCursor back as ?cursor=

# Overdrawing a wallet is refused:
curl -s -X POST $API/transactions -H 'content-type: application/json' -H 'Idempotency-Key: oops-1' \
  -d "{\"entries\":[
        {\"accountId\":\"$ALICE\",\"direction\":\"debit\", \"amount\":\"999999\",\"currency\":\"EUR\"},
        {\"accountId\":\"$BANK\", \"direction\":\"credit\",\"amount\":\"999999\",\"currency\":\"EUR\"}]}"
```

```json
{
  "type": "/problems/insufficient-funds",
  "title": "Insufficient funds",
  "status": 422,
  "detail": "Posting would take account … to a negative balance",
  "instance": "/transactions",
  "requestId": "6f0c…",
  "accountId": "…",
  "balance": "2950",
  "resultingBalance": "-997049"
}
```

```bash
# Corrections never edit history; they append the mirror image.
curl -s -X POST $API/transactions/<transaction-id>/reverse \
  -H 'content-type: application/json' -d '{"description":"Chargeback"}'
```

### Error catalogue

| Status | `type`                                                                                                                             | When                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 400    | `/problems/validation-error`                                                                                                       | Schema violation; `errors[]` lists each field                             |
| 404    | `/problems/account-not-found`, `/problems/transaction-not-found`                                                                   | Unknown id (in the path or referenced by an entry)                        |
| 409    | `/problems/idempotency-key-reused`                                                                                                 | Same key, different body                                                  |
| 409    | `/problems/transaction-already-reversed`                                                                                           | Includes the existing `reversalTransactionId`                             |
| 409    | `/problems/reversal-not-reversible`                                                                                                | Reversals cannot themselves be reversed                                   |
| 422    | `/problems/unbalanced-transaction`, `/problems/currency-mismatch`, `/problems/insufficient-funds`, `/problems/invalid-transaction` | Business rule violations                                                  |
| 503    | `/problems/concurrency-conflict`                                                                                                   | Retries exhausted under contention; nothing was written; `Retry-After: 1` |

## Design decisions

The three most consequential decisions have their own ADRs in [`docs/adr`](docs/adr).

### Why double-entry ([ADR 0001](docs/adr/0001-double-entry-with-integer-minor-units.md))

Every transaction is a set of entries whose debits equal its credits, per currency.
That makes "money created from nothing" a constraint violation instead of a bug you
find in a month-end reconciliation. It also makes the trial balance (Σ debit-normal
balances − Σ credit-normal balances) zero **by construction**. That is exactly what
the property-based tests assert after thousands of random postings.

The rule is enforced twice: in the pure domain layer (good errors, unit-testable)
and in Postgres by a **deferred constraint trigger** that re-checks each transaction at
`COMMIT`. Other invariants live in the schema too:

- an entry's currency must match its account's currency (a composite foreign key on
  `(account_id, currency)`);
- entries and transactions are **append-only** (triggers reject `UPDATE`, `DELETE`
  and `TRUNCATE`);
- an account's type and currency are immutable;
- a non-overdraftable account can never hold a negative cached balance (`CHECK`);
- a transaction can be reversed at most once (`UNIQUE`).

`test/integration/database-constraints.test.ts` bypasses the service and attacks
each of these with raw SQL.

### Why bigint minor units

JSON numbers become IEEE-754 doubles in most clients, which are exact only up to
2^53 and cannot represent most decimal fractions. Amounts are therefore
`bigint` in TypeScript, `BIGINT` in Postgres and canonical decimal strings on the
wire (`"1250"`; `"01250"`, `"12.50"` and the number `1250` are all rejected). The
driver layer parses `INT8` straight into `bigint`, and aggregates are cast to text
before conversion so `SUM(bigint)`, which returns `NUMERIC`, never passes through a
JS number. Tests post amounts above 2^60 to prove nothing is truncated.

### Idempotency ([ADR 0003](docs/adr/0003-idempotency-keys-in-the-posting-transaction.md))

`Idempotency-Key` is **required** on `POST /transactions`. The key, a SHA-256 hash
of the canonicalised request (so key order does not matter) and the full response
are written in the **same database transaction** as the posting. This means:

- money cannot move without the key being recorded, and the key cannot be
  recorded without the money moving;
- a replay returns the original status and body plus `Idempotent-Replayed: true`;
- the same key with a different body returns `409`;
- two identical requests racing each other produce one posting. The loser hits
  the primary key or a serialization failure, is retried, and then sees the
  winner's response.

Only successes are stored. A request refused for insufficient funds can be retried
with the same key after the account is topped up.

Keys expire after `IDEMPOTENCY_KEY_TTL_HOURS` (default 24, `0` keeps them forever).
Age is measured with the database clock that stamped the key, so app-server clock
skew cannot expire a key early. An expired key is treated as never used: its row is
replaced in the same transaction as the new posting, so a reused expired key posts
again (even with a different body) instead of replaying or returning `409`. Expired
rows are reclaimed by a separate job that deletes the oldest first in bounded
batches (each batch is its own short statement, backed by an index on `created_at`):

```bash
npm run purge:idempotency-keys        # dev (tsx); purge:idempotency-keys:prod runs dist/
```

Run it from cron or a Kubernetes CronJob. It is safe alongside live traffic because
the API already ignores expired keys; the purge only reclaims space.

### Isolation level ([ADR 0002](docs/adr/0002-serializable-isolation-with-retries.md))

Posting is read, check, then write: read balances, refuse overdrafts, insert entries
and update cached balances. Under `READ COMMITTED` two withdrawals can both pass the
check. The options were explicit row locks, conditional updates, optimistic
versions, or `SERIALIZABLE`.

I chose **`SERIALIZABLE` with a bounded retry loop** (exponential backoff with full
jitter; `503` with `Retry-After` once attempts are exhausted). Postgres's SSI then
guarantees that any interleaving of postings behaves like _some_ serial order. This
holds for every read the logic depends on, including the idempotency lookup, and
nobody has to remember to lock rows on each new code path. Balance updates also
carry an optimistic `version` check and are applied in account-id order. Both are
redundant under SSI, but they keep the repository safe if it is ever called at a
weaker level.

**Trade-off:** a single very hot account serializes its writers, and conflicts cost
retries. That is the right default for a ledger, where correctness is not
negotiable and most accounts are cold. The scaling path is described below.

The concurrency tests fire 30 competing withdrawals at a wallet that can afford 10,
and 60 random cross-transfers between five wallets. They then assert no overdraft, an exact
match with a serial replay of the accepted transfers, zero drift between cached
balances and the entry history, and a zero trial balance. CI runs them against
**PostgreSQL 17**, where conflicts and retries really happen.

### Balances: cached and derived

`accounts.balance` is a cache maintained in the posting transaction, so overdraft
checks and `GET /balance` are O(1). The `entries` table is the source of truth.
`?asOf=` recomputes from entries using a covering index on
`(account_id, posted_at) INCLUDE (direction, amount)`, and the test suite audits
cache against history after every scenario.

### Other choices

- **Layering**: `routes → services → repositories`, with a pure `domain` module
  (no I/O) that holds every business rule. Domain errors carry a stable `code` and
  know nothing about HTTP. One error handler maps them to problem+json.
- **Schemas as the single source of truth**: Zod schemas validate requests, type
  the handlers (via `fastify-type-provider-zod`), serialize responses (so
  undocumented fields cannot leak) and generate the OpenAPI document.
- **UUIDv7 identifiers** are time-ordered. Inserts stay append-mostly in the B-tree,
  and ids double as stable cursor keys, so no extra sequence column is needed.
  Cursors are opaque base64url tokens.
- **Plain-SQL migrations** (`migrations/NNNN_*.sql`) are reviewable by anyone who
  reads SQL. Kysely's migrator provides ordering, bookkeeping and an advisory lock.
  In Docker they run as a separate one-shot step before the app starts.
- **PGlite for tests**: the full suite runs against real Postgres semantics (triggers,
  deferred constraints, `SERIALIZABLE`) with no Docker, through a small custom Kysely
  dialect (`src/db/pglite-dialect.ts`). Production uses `pg` with a pool.
- **Operability**: pino JSON logs with a request id (taken from `x-request-id` when
  well-formed, generated otherwise, and echoed in responses and problem documents),
  `/healthz` for liveness, `/readyz` that checks the database and reports `503` while
  draining, graceful shutdown with a hard deadline, and env config validated by Zod
  at boot (all errors reported at once).

## Project layout

```
src/
  domain/          pure rules: account types, balancing, overdrafts, reversals, errors
  services/        use cases + DTOs; own transaction boundaries and idempotency
  repositories/    Kysely queries, one module per aggregate
  db/              connection factory, PGlite dialect, migrator, SERIALIZABLE retry,
                   migrate and idempotency-key purge CLIs
  http/            Zod schemas, routes, RFC 7807 error mapping
  lib/             uuidv7, cursors, request fingerprinting
  app.ts           Fastify composition root
  server.ts        process entry: config, logging, migrations, graceful shutdown
migrations/        versioned, forward-only SQL
test/
  unit/            domain, property-based (fast-check), retry logic, config, utilities
  integration/     HTTP via fastify.inject, DB constraints, idempotency, concurrency
docs/adr/          architecture decision records
```

## Configuration

| Variable                        | Default            | Notes                                                         |
| ------------------------------- | ------------------ | ------------------------------------------------------------- |
| `DATABASE_URL`                  | (required)         | `postgres://…`, `pglite:memory` or `pglite:<dir>` (dev only)  |
| `PORT` / `HOST`                 | `3000` / `0.0.0.0` |                                                               |
| `LOG_LEVEL`                     | `info`             | pino levels                                                   |
| `NODE_ENV`                      | `production`       | `development` enables pretty logs                             |
| `DATABASE_POOL_MAX`             | `10`               |                                                               |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000`             | Server-side statement timeout                                 |
| `MIGRATE_ON_START`              | `false`            | Convenient locally; production runs `migrate:prod` separately |
| `TX_MAX_ATTEMPTS`               | `8`                | Attempts per SERIALIZABLE unit of work before 503             |
| `IDEMPOTENCY_KEY_TTL_HOURS`     | `24`               | How long a key blocks duplicates; `0` disables expiry         |
| `IDEMPOTENCY_PURGE_BATCH_SIZE`  | `1000`             | Rows deleted per statement by the purge job                   |
| `SHUTDOWN_TIMEOUT_MS`           | `10000`            | Hard deadline for graceful shutdown                           |

## Intentionally out of scope

These were left out on purpose, to keep the core small and correct. Each would be
the next step in a production rollout:

- **Authentication, authorization and multi-tenancy.** With auth, idempotency keys
  would be scoped per client (`(client_id, key)`).
- **Currency exponents and FX.** The ledger stores minor units and does not know
  that JPY has 0 decimals. Conversions are modelled as balanced multi-currency
  transactions through clearing accounts, but there is no rate source.
- **Pending/authorized holds** (two-phase transfers). Only posted transactions exist.
- **Backdated or effective-dated postings.** `posted_at` is the database clock at
  posting time. `asOf` is exact for committed history. A long-running transaction
  can still commit slightly after a later-started one, so a balance queried for the
  last few milliseconds may change.
- **Hot-account scaling.** Sharded sub-accounts with sweeps, or an append-only
  write path with asynchronous balance projection.
- **Account lifecycle** (freeze, close), metadata and search, an outbox or event
  stream for downstream consumers, rate limiting, metrics and tracing (OpenTelemetry).

## License

[MIT](LICENSE) © jwin345-spec
