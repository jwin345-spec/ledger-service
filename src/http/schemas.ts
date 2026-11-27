import { z } from 'zod';
import { ACCOUNT_TYPES, DIRECTIONS } from '../domain/account.js';
import { MAX_MINOR_UNITS, parsePositiveMinorUnits } from '../domain/money.js';
import { decodeCursor } from '../lib/cursor.js';

/*
 * Request schemas validate and normalise input (e.g. amount strings become
 * bigint). Response schemas describe the DTOs the services return; Fastify
 * serialises through them, so a DTO drifting from its documented shape fails
 * loudly instead of leaking undocumented fields.
 */

export const Uuid = z.uuid();

export const CurrencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, 'must be an upper-case ISO 4217 code such as "EUR"')
  .meta({ description: 'ISO 4217 currency code', example: 'EUR' });

export const MinorUnits = z
  .string()
  .regex(
    /^[1-9][0-9]{0,18}$/,
    'must be a positive integer string without sign, decimals or leading zeros',
  )
  .meta({
    description: `Strictly positive integer amount in minor units (e.g. cents), as a decimal string. Max ${MAX_MINOR_UNITS}.`,
    example: '1250',
  })
  .transform((value, ctx) => {
    const amount = parsePositiveMinorUnits(value);
    if (amount === undefined) {
      ctx.addIssue({ code: 'custom', message: `must not exceed ${MAX_MINOR_UNITS}` });
      return z.NEVER;
    }
    return amount;
  });

const AmountString = z.string().meta({ description: 'Amount in minor units', example: '1250' });
const Timestamp = z.string().meta({ format: 'date-time', example: '2026-01-31T12:00:00.000Z' });

export const IdParams = z.object({ id: Uuid });

const Cursor = z
  .string()
  .transform((value, ctx) => {
    const id = decodeCursor(value);
    if (id === undefined) {
      ctx.addIssue({ code: 'custom', message: 'is not a valid cursor' });
      return z.NEVER;
    }
    return id;
  })
  .meta({ description: 'Opaque cursor from a previous response’s `nextCursor`' });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: Cursor.optional(),
});

// --- Accounts ---------------------------------------------------------------

export const CreateAccountBody = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(ACCOUNT_TYPES),
  currency: CurrencyCode,
  allowNegativeBalance: z
    .boolean()
    .default(false)
    .meta({ description: 'Whether the balance may go below zero (default false).' }),
});

export const AccountResponse = z
  .object({
    id: Uuid,
    name: z.string(),
    type: z.enum(ACCOUNT_TYPES),
    currency: z.string(),
    allowNegativeBalance: z.boolean(),
    balance: AmountString.meta({
      description: "Current balance in minor units, in the account's normal direction",
    }),
    createdAt: Timestamp,
  })
  .meta({ id: 'Account' });

export const AccountPageResponse = z
  .object({ data: z.array(AccountResponse), nextCursor: z.string().nullable() })
  .meta({ id: 'AccountPage' });

export const BalanceQuery = z.object({
  asOf: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .optional()
    .meta({
      description: 'Return the balance including only entries posted at or before this instant',
    }),
});

export const BalanceResponse = z
  .object({
    accountId: Uuid,
    currency: z.string(),
    balance: AmountString,
    asOf: Timestamp.nullable(),
  })
  .meta({ id: 'Balance' });

export const EntryResponse = z
  .object({
    id: Uuid,
    transactionId: Uuid,
    accountId: Uuid,
    direction: z.enum(DIRECTIONS),
    amount: AmountString,
    currency: z.string(),
    postedAt: Timestamp,
  })
  .meta({ id: 'Entry' });

export const EntryPageResponse = z
  .object({ data: z.array(EntryResponse), nextCursor: z.string().nullable() })
  .meta({ id: 'EntryPage' });

// --- Transactions -----------------------------------------------------------

export const EntryInputBody = z.object({
  accountId: Uuid,
  direction: z.enum(DIRECTIONS),
  amount: MinorUnits,
  currency: CurrencyCode,
});

export const CreateTransactionBody = z.object({
  description: z.string().max(500).default(''),
  entries: z
    .array(EntryInputBody)
    .min(2)
    .max(100)
    .meta({ description: 'At least two entries; debits must equal credits per currency.' }),
});

export const IdempotencyHeaders = z.looseObject({
  'idempotency-key': z
    .string()
    .min(1)
    .max(255)
    .meta({ description: 'Client-generated unique key (a UUID is recommended).' }),
});

/** The body is optional: an empty POST reverses with a default description. */
export const ReverseTransactionBody = z
  .object({ description: z.string().max(500).optional() })
  .nullish();

export const TransactionResponse = z
  .object({
    id: Uuid,
    description: z.string(),
    postedAt: Timestamp,
    reversesTransactionId: Uuid.nullable(),
    reversedByTransactionId: Uuid.nullable(),
    entries: z.array(
      z.object({
        id: Uuid,
        accountId: Uuid,
        direction: z.enum(DIRECTIONS),
        amount: AmountString,
        currency: z.string(),
      }),
    ),
  })
  .meta({ id: 'Transaction' });

// --- Errors & health ----------------------------------------------------------

export const ProblemResponse = z
  .looseObject({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    requestId: z.string().optional(),
  })
  .meta({ id: 'Problem', description: 'RFC 7807 problem details' });

export const HealthResponse = z.object({ status: z.string() });
