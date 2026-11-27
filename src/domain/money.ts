/**
 * Money is represented as an integer count of minor units (cents, pence, ...)
 * in a bigint. Floating point is never used for amounts anywhere in the
 * service: request payloads carry amounts as decimal strings, the database
 * stores them as BIGINT, and responses render them back as strings.
 */

/** Largest value representable by a Postgres BIGINT column. */
export const MAX_MINOR_UNITS = 9_223_372_036_854_775_807n;

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MINOR_UNITS_PATTERN = /^[1-9][0-9]*$/;

export type Currency = string;

export function isCurrency(value: string): value is Currency {
  return CURRENCY_PATTERN.test(value);
}

/**
 * Parses a strictly positive amount of minor units. Leading zeros, signs,
 * decimal points and exponents are rejected so that every amount has exactly
 * one textual representation.
 */
export function parsePositiveMinorUnits(value: string): bigint | undefined {
  if (!MINOR_UNITS_PATTERN.test(value)) {
    return undefined;
  }
  const amount = BigInt(value);
  return amount <= MAX_MINOR_UNITS ? amount : undefined;
}
