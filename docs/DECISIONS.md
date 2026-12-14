# Architecture Decision Records

Short ADRs. Each records the context, the decision, and its consequences. Technical ADRs for
raw SQL, the constraint trigger, the outbox and `SKIP LOCKED` are added in the phases that
implement them.

---

## ADR-001: Integration tests use real Postgres via `DATABASE_URL`, one database per test file

**Status:** accepted (phase 0)

**Context.** Most of the correctness guarantees in this project are enforced by Postgres:
deferred constraint triggers, immutability triggers, unique constraints, `SKIP LOCKED`.
Mocks cannot test these. Testcontainers requires a Docker daemon in every environment and
adds a dependency.

**Decision.** A single test harness reads `DATABASE_URL`. It works against docker-compose
Postgres locally and a Postgres service container in CI. Migrations are applied once to a
**template database**; each integration test file then gets its own throwaway database via
`CREATE DATABASE ... TEMPLATE ...`. Concurrency tests open real, separate connections.

**Consequences.** Triggers, enum types and `search_path` behave exactly as in production, and
test files are isolated and can run in parallel. Cloning a template needs exclusive access to
it, so the harness creates per-file databases serially. Testcontainers is not used.

---

## ADR-002: Dispute fees: received fee is never returned; countered fee is returned on a win

**Status:** accepted (phase 1). **Verified** against Stripe's published pages (checked by the
project owner, December 2026):

- [Dispute fees FAQ](https://support.stripe.com/questions/dispute-fees-faq)
- [June 2025 pricing updates for disputes](https://support.stripe.com/questions/june-2025-pricing-updates-for-disputes)

**Context.** Stripe charges two separate dispute fees:

- **Dispute received fee:** charged when the dispute opens. It cannot be avoided and is
  **not returned**, even when the merchant wins.
- **Dispute countered fee:** charged **only** when the merchant counters (submits evidence),
  and **returned if the merchant wins**.

**Decision.** Ledger flows:

| Transition                        | Entry kind           | Postings (Dr = debit, Cr = credit)                                                                                                                        |
| --------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dispute created (`opened`)        | `dispute_opened`     | Dr disputed_funds_held / Cr merchant_balance (disputed amount); Dr dispute_fees / Cr merchant_balance (received fee)                                      |
| `evidence_due -> submitted`       | `evidence_submitted` | Dr dispute_fees / Cr merchant_balance (countered fee)                                                                                                     |
| `submitted -> won`                | `dispute_won`        | Dr merchant_balance / Cr disputed_funds_held (disputed amount); Dr merchant_balance / Cr dispute_fees (the countered fee actually expensed, nothing else) |
| `submitted -> lost`, `-> expired` | `funds_written_off`  | Dr dispute_losses / Cr disputed_funds_held (disputed amount). Both fees stay expensed                                                                     |

An `expired` case never submitted evidence, so it never incurred a countered fee.

**Fee amounts.** Ledger code never hard-codes a fee. Amounts come from the fee details in the
Stripe webhook payload when present; otherwise from a configured default per currency
(configuration arrives with webhook intake in phase 3, and every use of a default is flagged in
the docs).

**Unverified.** What Stripe **test-mode** webhook payloads actually contain (whether the
received and countered fees appear in `balance_transactions[].fee_details`, and when) has
**not** been verified. This must be checked against real test-mode events in phase 3 before
relying on it.

**Consequences.** Winning a dispute still costs the received fee. The database enforces that a
dispute's net countered fee is zero once won, that `expired` disputes carry no
`evidence_submitted` entry, and that each lifecycle entry exists at most once per dispute (see
ARCHITECTURE.md, "Ledger design").

---

## ADR-003: Stripe `lost` with no evidence submitted maps to `expired`

**Status:** accepted (phase 0, implemented in phases 2–4)

**Context.** Our state machine only allows `submitted -> lost`. Stripe can close a dispute as
`lost` without the merchant ever submitting evidence.

**Decision.** A Stripe `lost` on a case in `opened` or `evidence_due` moves it to `expired`.
`expired` writes off the held funds **exactly as** `lost` does.

**Race.** If our deadline sweeper expires a case first and Stripe's `lost` event arrives
later, the case stays `expired` and the write-off is **not** posted a second time. The
write-off will be keyed to the dispute so the database itself allows it at most once
(designed in phase 1), and a dedicated test will cover this race.

---

## ADR-004: Stripe inquiries (`warning_*` statuses) are out of scope

**Status:** accepted (phase 0)

**Context.** Inquiries (`warning_needs_response`, `warning_under_review`, `warning_closed`)
are pre-dispute and move no funds.

**Decision.** Webhooks for disputes in `warning_*` statuses are recorded in `webhook_events`
and acknowledged, but do not create cases. Listed under "Known limitations".

---

## ADR-005: Raw SQL with `pg`, no ORM

**Status:** accepted (phase 1)

**Context.** The project's guarantees are database features: constraint triggers, partial
unique indexes, `FOR UPDATE`, `SKIP LOCKED`, transaction-local settings. ORMs tend to hide
these, generate queries the author didn't write, and encourage enforcing rules in app code.

**Decision.** SQL migrations (node-pg-migrate, `.sql` files) and parameterized queries through
`pg`. Small typed repository functions wrap the queries.

**Consequences.** More boilerplate when mapping rows to types; in exchange, every query that
touches money is visible in review and testable as written.

---

## ADR-006: Ledger balance and state consistency as DEFERRABLE INITIALLY DEFERRED constraint triggers

**Status:** accepted (phase 1)

**Context.** A `CHECK` constraint sees one row, and an immediate trigger sees an entry that is
still half-written. "This entry's postings sum to zero" and "this dispute's ledger matches its
state" are properties of a set of rows that is complete only at the end of the transaction.

**Decision.** Constraint triggers declared `DEFERRABLE INITIALLY DEFERRED`, firing per inserted
row and checking at `COMMIT`. They fire on both `postings` and `journal_entries`, so an entry with
no postings is caught too. Postings may only be inserted in the entry's own transaction, so a
committed entry cannot be changed by appending rows later.

**Consequences.** A violating transaction fails at `COMMIT`, so callers must treat COMMIT errors
as normal failures (`withTransaction` does). Checks run once per inserted row; with ≤ 4 postings
per entry that is negligible. Benchmarked in phase 7.

---

## ADR-007: Signed posting amounts

**Status:** accepted (phase 1)

**Context.** Postings can be stored as `(debit, credit)` columns, as `direction + amount`, or as
one signed amount.

**Decision.** One signed `bigint amount_cents` with `CHECK (amount_cents <> 0)`: positive is a
debit, negative a credit. The `trial_balance` view presents debit and credit columns for humans.

**Consequences.** Balance checks are `sum() = 0` with no case analysis. The convention must be
stated wherever amounts are shown; it is in the migration header and in ARCHITECTURE.md.
