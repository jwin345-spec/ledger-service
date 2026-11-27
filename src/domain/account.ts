import type { Currency } from './money.js';

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const DIRECTIONS = ['debit', 'credit'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export interface Account {
  readonly id: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: Currency;
  /**
   * When false the account's balance (in its normal direction) may never go
   * below zero. Customer wallets are the typical example; clearing and
   * settlement accounts usually allow negative balances.
   */
  readonly allowNegativeBalance: boolean;
  /** Balance in minor units, expressed in the account's normal direction. */
  readonly balance: bigint;
  /** Incremented on every balance change; used for optimistic locking. */
  readonly version: number;
  readonly createdAt: Date;
}

/**
 * Assets and expenses increase with debits; liabilities, equity and revenue
 * increase with credits. This is the accounting identity
 * Assets + Expenses = Liabilities + Equity + Revenue rearranged by side.
 */
export function normalSide(type: AccountType): Direction {
  return type === 'asset' || type === 'expense' ? 'debit' : 'credit';
}

/** The signed effect of a single entry on an account's normal-side balance. */
export function balanceEffect(type: AccountType, direction: Direction, amount: bigint): bigint {
  return direction === normalSide(type) ? amount : -amount;
}

/** Computes a normal-side balance from raw debit and credit totals. */
export function balanceFromTotals(type: AccountType, debits: bigint, credits: bigint): bigint {
  return normalSide(type) === 'debit' ? debits - credits : credits - debits;
}
