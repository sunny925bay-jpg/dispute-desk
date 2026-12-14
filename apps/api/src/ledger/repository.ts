import type { Queryable } from '../db/pg.js';
import { assertBalanced } from './entries.js';
import { ACCOUNT, type JournalEntryDraft } from './types.js';

/**
 * Insert a journal entry and its postings. Must run inside a transaction: the database checks
 * balance and dispute consistency at COMMIT.
 */
export async function insertJournalEntry(
  client: Queryable,
  entry: JournalEntryDraft & { reversalOf?: number },
): Promise<number> {
  assertBalanced(entry); // fail fast with a clear message; the database enforces it regardless
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO journal_entries (kind, dispute_id, description, reversal_of)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [entry.kind, entry.disputeId, entry.description, entry.reversalOf ?? null],
  );
  const entryId = rows[0]?.id;
  if (entryId === undefined) throw new Error('journal entry insert returned no id');

  const inserted = await client.query(
    `INSERT INTO postings (journal_entry_id, account_id, currency, amount_cents)
     SELECT $1, a.id, p.currency, p.amount_cents
       FROM unnest($2::text[], $3::text[], $4::bigint[]) WITH ORDINALITY
            AS p(account_code, currency, amount_cents, ord)
       JOIN ledger_accounts a ON a.code = p.account_code
      ORDER BY p.ord`,
    [
      entryId,
      entry.postings.map((p) => p.account),
      entry.postings.map((p) => p.currency),
      entry.postings.map((p) => p.amountCents),
    ],
  );
  if (inserted.rowCount !== entry.postings.length) {
    throw new Error(`journal entry ${entryId}: unknown ledger account in postings`);
  }
  return entryId;
}

/** Cents debited to dispute_fees by this dispute's evidence_submitted entry (0 if none). */
export async function counteredFeeExpensed(client: Queryable, disputeId: number): Promise<number> {
  const { rows } = await client.query<{ cents: number }>(
    `SELECT coalesce(sum(p.amount_cents), 0)::bigint AS cents
       FROM postings p
       JOIN journal_entries j ON j.id = p.journal_entry_id
       JOIN ledger_accounts a ON a.id = p.account_id
      WHERE j.dispute_id = $1 AND j.kind = 'evidence_submitted' AND a.code = $2`,
    [disputeId, ACCOUNT.disputeFees],
  );
  return rows[0]?.cents ?? 0;
}

export interface TrialBalanceRow {
  accountCode: string;
  currency: string;
  debitCents: number;
  creditCents: number;
  netCents: number;
}

export async function trialBalance(client: Queryable): Promise<TrialBalanceRow[]> {
  const { rows } = await client.query<TrialBalanceRow>(
    `SELECT account_code AS "accountCode", currency, debit_cents AS "debitCents",
            credit_cents AS "creditCents", net_cents AS "netCents"
       FROM trial_balance ORDER BY currency, account_code`,
  );
  return rows;
}
