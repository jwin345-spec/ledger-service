# ADR 0002: SERIALIZABLE transactions with bounded retries for postings

- Status: Accepted
- Date: 2026-10-04

## Context

Posting a transaction is a read-check-write cycle. We read the touched accounts, check
that no non-overdraftable account goes negative, then insert entries and update the
cached balances. Two concurrent withdrawals from the same wallet can both pass the
check against the same stale balance. Under `READ COMMITTED` that is a classic lost
update, and it leads to an overdraft.

Options considered:

| Option                                                                           | Pros                                                                                  | Cons                                                                                                                                         |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `SELECT ... FOR UPDATE` row locks under `READ COMMITTED`                         | No retries; predictable                                                               | Every code path must remember to lock, in a consistent order. Missing one lock is a silent bug.                                              |
| Optimistic locking only (`version` column)                                       | Cheap; works under any isolation                                                      | Protects only rows we update. It does not protect reads that influence the decision but are not written, such as the idempotency-key lookup. |
| Atomic conditional `UPDATE ... SET balance = balance + x WHERE balance + x >= 0` | Single statement, very fast                                                           | The business rule moves into SQL and gets duplicated for every rule we add.                                                                  |
| **`SERIALIZABLE` (SSI) + retry the whole unit of work**                          | Correct by default for _any_ read/write pattern; the domain logic stays in TypeScript | Conflicting transactions abort (`40001`) and must be retried; there is more wasted work under heavy contention on hot accounts.              |

## Decision

All balance-affecting writes (posting, reversing) run in a `SERIALIZABLE`
transaction via `withSerializableRetry`, which:

- retries on `40001` (serialization failure), `40P01` (deadlock), optimistic-lock
  misses, and unique violations on the two constraints that only race conditions
  can trip (`idempotency_keys_pkey`, `transactions_reverses_transaction_id_key`).
  A retry re-reads state, so it turns those races into the correct domain outcome:
  a replay, or "already reversed";
- uses exponential backoff with full jitter (5 ms base, 250 ms cap);
- gives up after `TX_MAX_ATTEMPTS` (default 8) and answers `503` with `Retry-After`.
  Nothing has been written at that point, so retrying is safe.

The `version` column is kept as well. Every balance `UPDATE` asserts the version it
read. Under `SERIALIZABLE` this is redundant, but it keeps the repository correct if
someone calls it under a weaker isolation level. Balance updates are applied in
account-id order to keep lock acquisition deterministic.

## Consequences

- Correctness does not depend on developers remembering to lock rows.
- A single hot account (one merchant receiving everything) serializes its writers.
  Throughput on that account is bounded by commit latency, and retries add load. If
  that becomes the bottleneck, the usual next steps are sharded "sub-accounts"
  with periodic sweeps, or an append-only design with asynchronous balance
  projection (see README, out of scope).
- The concurrency tests prove the invariants (no overdraft, no drift between cached
  balances and entries, zero trial balance). They run against real Postgres in CI,
  where conflicts genuinely occur. Locally the suite uses PGlite, which is
  single-session, so the same tests pass trivially there.
