import { sql } from 'kysely';
import { normalSide, type AccountType } from '../../src/domain/account.js';
import type { Db } from '../../src/db/database.js';

export interface LedgerAudit {
  /** Sum of (debits - credits) across all entries, per currency. Must be 0. */
  readonly trialBalance: Map<string, bigint>;
  /** Accounts whose cached balance differs from the one derived from entries. */
  readonly drift: { accountId: string; cached: bigint; derived: bigint }[];
  readonly balances: Map<string, bigint>;
}

/** Recomputes everything from the immutable entries table and compares. */
export async function auditLedger(db: Db): Promise<LedgerAudit> {
  const trialRows = await sql<{ currency: string; net: string }>`
    select currency, sum(case direction when 'debit' then amount else -amount end)::text as net
    from entries group by currency
  `.execute(db);

  const accountRows = await sql<{
    id: string;
    type: AccountType;
    cached: string;
    netDebit: string;
  }>`
    select a.id, a.type, a.balance::text as cached,
           coalesce(sum(case e.direction when 'debit' then e.amount else -e.amount end), 0)::text
             as net_debit
    from accounts a left join entries e on e.account_id = a.id
    group by a.id, a.type, a.balance
  `.execute(db);

  const drift: LedgerAudit['drift'] = [];
  const balances = new Map<string, bigint>();
  for (const row of accountRows.rows) {
    const netDebit = BigInt(row.netDebit);
    const derived = normalSide(row.type) === 'debit' ? netDebit : -netDebit;
    const cached = BigInt(row.cached);
    balances.set(row.id, cached);
    if (derived !== cached) {
      drift.push({ accountId: row.id, cached, derived });
    }
  }

  return {
    trialBalance: new Map(trialRows.rows.map((row) => [row.currency, BigInt(row.net)])),
    drift,
    balances,
  };
}
