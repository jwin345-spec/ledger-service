# ADR 0003: Idempotency keys stored atomically with the posting

- Status: Accepted
- Date: 2026-10-04

## Context

Clients retry: mobile apps on flaky networks, job queues with at-least-once delivery,
gateways that time out after 30 seconds while the request is still running. Without
protection, a retried "move EUR 50 from Alice to Bob" moves EUR 100.

## Decision

- `POST /transactions` **requires** an `Idempotency-Key` header (1–255 chars). The
  header is required rather than optional because an endpoint that moves money
  should not be called unsafely by default.
- The key, a SHA-256 fingerprint of the canonicalised request body (keys sorted,
  amounts as strings), and the full response are written to `idempotency_keys`
  **in the same SERIALIZABLE transaction** as the posting. There is no window where
  money moved but the key was not recorded, or the reverse.
- On a repeat request:
  - same key and same fingerprint: return the **stored** response (status and body)
    with `Idempotent-Replayed: true`. It is the original snapshot. If the
    transaction has since been reversed, the replay still shows what the first
    response said, and `GET /transactions/:id` shows the current state.
  - same key and a different fingerprint: `409 idempotency-key-reused`.
- Concurrent requests with the same key race on the key's primary key. The loser
  aborts (`40001` or `23505`), is retried by the transaction runner, and then finds
  the winner's row, so it returns a replay. A test fires 8 identical requests in
  parallel and asserts exactly one posting.
- **Only successful responses are stored.** A request rejected by validation or a
  business rule (for example insufficient funds) leaves no row, so the client may
  retry with the same key once the condition changes. This trades strict
  "same key always returns the same answer" semantics for a simpler client
  contract. Stripe-style APIs differ here, and that is a deliberate choice.

## Consequences

- Keys are global, not per-client, because the service has no authentication
  yet. With auth, the primary key becomes `(client_id, key)`.
- Keys expire after `IDEMPOTENCY_KEY_TTL_HOURS` (default 24 h; `0` keeps them
  forever). Expiry is judged by the database clock (`created_at < now() - ttl`),
  never the app server's. Within the posting transaction an expired row is
  deleted and replaced, so the key behaves exactly as if it had never been used,
  and concurrent reuses of one expired key still produce a single posting.
  `npm run purge:idempotency-keys` deletes expired rows oldest-first in bounded
  batches so the table stops growing without bound. (Added 2026-12-08, migration
  `0002`.)
- `POST /transactions/:id/reverse` does not take a key. It is naturally idempotent
  in effect: a second attempt gets `409 transaction-already-reversed`, which
  carries the existing reversal's id. A UNIQUE constraint guarantees this.
