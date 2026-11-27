import { type AccountType, balanceFromTotals } from '../domain/account.js';
import { AccountNotFoundError } from '../domain/errors.js';
import type { Db } from '../db/database.js';
import { toPage } from '../lib/cursor.js';
import { uuidv7 } from '../lib/uuidv7.js';
import * as accounts from '../repositories/account-repository.js';
import * as transactions from '../repositories/transaction-repository.js';
import {
  type AccountDto,
  type BalanceDto,
  type EntryDto,
  type Page,
  toAccountDto,
  toEntryDto,
} from './dto.js';

export interface CreateAccountCommand {
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly allowNegativeBalance: boolean;
}

export interface PageRequest {
  readonly limit: number;
  /** Decoded cursor: the id of the last item on the previous page. */
  readonly after?: string | undefined;
}

export class AccountService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async create(command: CreateAccountCommand): Promise<AccountDto> {
    const account = await accounts.insertAccount(this.#db, { id: uuidv7(), ...command });
    return toAccountDto(account);
  }

  async get(id: string): Promise<AccountDto> {
    const account = await accounts.findAccountById(this.#db, id);
    if (!account) {
      throw new AccountNotFoundError(id);
    }
    return toAccountDto(account);
  }

  async list(page: PageRequest): Promise<Page<AccountDto>> {
    const rows = await accounts.listAccounts(this.#db, {
      limit: page.limit + 1,
      afterId: page.after,
    });
    return toPage(rows, page.limit, (row) => row.id, toAccountDto);
  }

  /**
   * The current balance comes from the cached column maintained on every
   * posting. A point-in-time balance is recomputed from the immutable entry
   * history, which is what makes `asOf` trustworthy for audits.
   */
  async balance(id: string, asOf?: Date): Promise<BalanceDto> {
    const account = await accounts.findAccountById(this.#db, id);
    if (!account) {
      throw new AccountNotFoundError(id);
    }
    if (asOf === undefined) {
      return {
        accountId: account.id,
        currency: account.currency,
        balance: account.balance.toString(),
        asOf: null,
      };
    }
    const totals = await transactions.sumEntriesForAccount(this.#db, id, asOf);
    return {
      accountId: account.id,
      currency: account.currency,
      balance: balanceFromTotals(account.type, totals.debits, totals.credits).toString(),
      asOf: asOf.toISOString(),
    };
  }

  async entries(id: string, page: PageRequest): Promise<Page<EntryDto>> {
    const account = await accounts.findAccountById(this.#db, id);
    if (!account) {
      throw new AccountNotFoundError(id);
    }
    const rows = await transactions.listEntriesForAccount(this.#db, id, {
      limit: page.limit + 1,
      beforeId: page.after,
    });
    return toPage(rows, page.limit, (row) => row.id, toEntryDto);
  }
}
