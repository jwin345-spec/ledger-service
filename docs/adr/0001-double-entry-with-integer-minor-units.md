# ADR 0001: Double-entry model with integer minor units

- Status: Accepted
- Date: 2026-10-04

## Context

The service holds balances that represent real money: customer wallets, settlement
accounts, fee revenue. Two failure modes matter more than anything else:

1. **Money appearing or disappearing.** A bug that credits a wallet without debiting
   something else creates money out of thin air, and nobody notices until a
   reconciliation fails weeks later.
2. **Rounding.** IEEE-754 doubles cannot represent `0.10` exactly. Any
   arithmetic on floats eventually produces a balance that is off by a fraction of a
   cent, and the error compounds.

## Decision

- Every movement is a **transaction of two or more entries**. Each entry debits or
  credits exactly one account. Debits must equal credits **per currency** in
  every transaction. Mixed-currency transactions are allowed (FX through clearing
  accounts) as long as each currency balances on its own.
- Accounts have one of the five classic types (asset, liability, equity, revenue,
  expense). The type determines the **normal side**: the balance an API client sees
  is positive in the direction that account is supposed to grow.
- Amounts are **integer minor units** (`bigint` in TypeScript, `BIGINT` in Postgres,
  decimal **strings** on the wire). Floats are not used for money anywhere. Request
  amounts must be canonical (`"1250"`, never `"01250"`, `"12.50"` or `1250`).
- The balancing rule lives in the pure domain layer (`assertBalanced`) **and** in a
  deferred constraint trigger that re-checks every transaction at `COMMIT`. A bug in
  the service, a hand-written SQL fix or a future second writer still cannot commit an
  unbalanced ledger.

## Consequences

- The trial balance is zero by construction, and this is checked: a property-based
  test generates thousands of random balanced transactions and asserts it, both
  against the pure domain model and end-to-end through HTTP and Postgres.
- Clients must work with strings for amounts. That costs some convenience, but it
  is the only encoding that survives every JSON parser without precision loss.
  (JavaScript numbers are exact only up to 2^53.)
- The service does not know how many decimal places a currency has (`JPY` 0, `EUR`
  2, `KWD` 3). Formatting for display is the client's job. See the README's
  "out of scope" section.
