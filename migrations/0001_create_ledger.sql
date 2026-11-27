-- Core double-entry ledger schema.
--
-- Invariants enforced here (in addition to the domain layer):
--   * every transaction has >= 2 entries and balances per currency
--     (deferred constraint trigger, checked at COMMIT)
--   * an entry's currency equals its account's currency (composite FK)
--   * entries and transactions are append-only (triggers reject UPDATE/DELETE)
--   * an account's currency and type never change
--   * a non-overdraftable account never has a negative cached balance (CHECK)
--   * a transaction can be reversed at most once (UNIQUE)

CREATE TABLE accounts (
  id                     uuid PRIMARY KEY,
  name                   text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  type                   text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  currency               text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  allow_negative_balance boolean NOT NULL DEFAULT false,
  -- Cached balance in minor units, in the account's normal direction. The
  -- entries table is the source of truth; this column exists so overdraft
  -- checks do not have to aggregate the full history on every posting.
  balance                bigint NOT NULL DEFAULT 0,
  version                integer NOT NULL DEFAULT 0,
  created_at             timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  CONSTRAINT accounts_non_negative_balance CHECK (allow_negative_balance OR balance >= 0),
  CONSTRAINT accounts_id_currency_key UNIQUE (id, currency)
);

CREATE TABLE transactions (
  id                      uuid PRIMARY KEY,
  description             text NOT NULL CHECK (char_length(description) <= 500),
  reverses_transaction_id uuid REFERENCES transactions (id),
  -- Truncated to milliseconds so values round-trip exactly through JSON/JS Date,
  -- which keeps `asOf` queries using a previously returned timestamp inclusive.
  posted_at               timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  CONSTRAINT transactions_reverses_transaction_id_key UNIQUE (reverses_transaction_id),
  CONSTRAINT transactions_not_self_reversing CHECK (reverses_transaction_id <> id)
);

CREATE TABLE entries (
  id             uuid PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions (id),
  account_id     uuid NOT NULL,
  currency       text NOT NULL,
  direction      text NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount         bigint NOT NULL CHECK (amount > 0),
  -- Denormalised from transactions.posted_at for point-in-time balance queries.
  posted_at      timestamptz NOT NULL,
  CONSTRAINT entries_account_currency_fkey
    FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency)
);

-- Account statements (cursor pagination by id, which is a UUIDv7).
CREATE INDEX entries_account_id_id_idx ON entries (account_id, id DESC);
-- Point-in-time balances.
CREATE INDEX entries_account_id_posted_at_idx ON entries (account_id, posted_at) INCLUDE (direction, amount);
CREATE INDEX entries_transaction_id_idx ON entries (transaction_id);

CREATE TABLE idempotency_keys (
  key             text PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 255),
  request_hash    text NOT NULL,
  response_status integer NOT NULL,
  response_body   jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Balanced-transaction constraint
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_assert_transaction_balanced(tx_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  entry_count        integer;
  offending_currency text;
BEGIN
  SELECT count(*) INTO entry_count FROM entries WHERE transaction_id = tx_id;
  IF entry_count < 2 THEN
    RAISE EXCEPTION 'transaction % has % entries; at least 2 are required', tx_id, entry_count
      USING ERRCODE = 'LG001';
  END IF;

  SELECT currency INTO offending_currency
    FROM entries
   WHERE transaction_id = tx_id
   GROUP BY currency
  HAVING sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END) <> 0
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'transaction % does not balance for currency %', tx_id, offending_currency
      USING ERRCODE = 'LG001';
  END IF;
END;
$$;

CREATE FUNCTION ledger_check_transaction_row() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ledger_assert_transaction_balanced(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION ledger_check_entry_row() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ledger_assert_transaction_balanced(NEW.transaction_id);
  RETURN NULL;
END;
$$;

-- Deferred to COMMIT so entries can be inserted one statement at a time.
CREATE CONSTRAINT TRIGGER transactions_balanced
  AFTER INSERT ON transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_transaction_row();

CREATE CONSTRAINT TRIGGER entries_balanced
  AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_entry_row();

-- ---------------------------------------------------------------------------
-- Immutability
-- ---------------------------------------------------------------------------

CREATE FUNCTION ledger_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed; post a reversal instead', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'LG002';
END;
$$;

CREATE TRIGGER entries_append_only
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

CREATE TRIGGER entries_no_truncate
  BEFORE TRUNCATE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();

CREATE TRIGGER transactions_append_only
  BEFORE UPDATE OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

CREATE TRIGGER transactions_no_truncate
  BEFORE TRUNCATE ON transactions
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();

CREATE FUNCTION ledger_protect_account_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.currency <> OLD.currency OR NEW.type <> OLD.type THEN
    RAISE EXCEPTION 'account id, currency and type are immutable' USING ERRCODE = 'LG002';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER accounts_identity_immutable
  BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_protect_account_identity();
