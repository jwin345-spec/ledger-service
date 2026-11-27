/**
 * Domain errors carry a stable machine-readable `code`. They deliberately know
 * nothing about HTTP; the transport layer maps codes to status codes and
 * RFC 7807 problem documents.
 */
export type DomainErrorCode =
  | 'invalid-transaction'
  | 'unbalanced-transaction'
  | 'currency-mismatch'
  | 'insufficient-funds'
  | 'account-not-found'
  | 'transaction-not-found'
  | 'transaction-already-reversed'
  | 'reversal-not-reversible'
  | 'idempotency-key-reused'
  | 'concurrency-conflict';

export abstract class DomainError extends Error {
  abstract readonly code: DomainErrorCode;

  /** Structured, client-safe details included in the problem document. */
  readonly details: Readonly<Record<string, unknown>>;

  protected constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.details = details;
  }
}

export class InvalidTransactionError extends DomainError {
  readonly code = 'invalid-transaction';

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, details);
  }
}

export class UnbalancedTransactionError extends DomainError {
  readonly code = 'unbalanced-transaction';

  constructor(currency: string, debits: bigint, credits: bigint) {
    super(`Debits (${debits}) and credits (${credits}) do not balance for currency ${currency}`, {
      currency,
      debits: debits.toString(),
      credits: credits.toString(),
    });
  }
}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'currency-mismatch';

  constructor(accountId: string, accountCurrency: string, entryCurrency: string) {
    super(
      `Entry currency ${entryCurrency} does not match account ${accountId} currency ${accountCurrency}`,
      { accountId, accountCurrency, entryCurrency },
    );
  }
}

export class InsufficientFundsError extends DomainError {
  readonly code = 'insufficient-funds';

  constructor(accountId: string, balance: bigint, attemptedBalance: bigint) {
    super(`Posting would take account ${accountId} to a negative balance`, {
      accountId,
      balance: balance.toString(),
      resultingBalance: attemptedBalance.toString(),
    });
  }
}

export class AccountNotFoundError extends DomainError {
  readonly code = 'account-not-found';

  constructor(accountId: string) {
    super(`Account ${accountId} does not exist`, { accountId });
  }
}

export class TransactionNotFoundError extends DomainError {
  readonly code = 'transaction-not-found';

  constructor(transactionId: string) {
    super(`Transaction ${transactionId} does not exist`, { transactionId });
  }
}

export class TransactionAlreadyReversedError extends DomainError {
  readonly code = 'transaction-already-reversed';

  constructor(transactionId: string, reversalId: string) {
    super(`Transaction ${transactionId} has already been reversed by ${reversalId}`, {
      transactionId,
      reversalTransactionId: reversalId,
    });
  }
}

export class ReversalNotReversibleError extends DomainError {
  readonly code = 'reversal-not-reversible';

  constructor(transactionId: string) {
    super(
      `Transaction ${transactionId} is itself a reversal; post a new transaction to re-apply it`,
      { transactionId },
    );
  }
}

export class IdempotencyKeyReusedError extends DomainError {
  readonly code = 'idempotency-key-reused';

  constructor(key: string) {
    super(`Idempotency-Key "${key}" was already used with a different request payload`, { key });
  }
}

export class ConcurrencyConflictError extends DomainError {
  readonly code = 'concurrency-conflict';

  constructor(attempts: number) {
    super(
      `The operation conflicted with concurrent writes and was aborted after ${attempts} attempts`,
      {
        attempts,
      },
    );
  }
}
