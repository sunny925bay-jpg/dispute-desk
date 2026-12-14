# Phase 1 walkthrough: the database holds the line

## What was built

Three SQL migrations in `apps/api/migrations/` and a thin TypeScript layer on top.

1. **Disputes and the state machine** (`1797206400000_disputes.sql`). A `disputes` table, an
   append-only `dispute_events` audit log, and a trigger that refuses any status change that is
   not one of the six legal transitions. Every change is attributed to an actor (Stripe
   webhook, sweeper, agent or system) by a trigger, so nobody can forget to write the audit row.
2. **The ledger** (`1797206400001_ledger.sql`). `ledger_accounts`, `journal_entries` and
   `postings`, where each posting is a signed amount in integer cents (positive = debit,
   negative = credit). A deferred constraint trigger checks at `COMMIT` that every entry has at
   least two postings and sums to zero per currency. Other triggers make postings, entries,
   accounts and audit rows impossible to update, delete or truncate.
3. **State/ledger agreement** (`1797206400002_dispute_ledger_consistency.sql`). Another deferred
   check: at `COMMIT`, a dispute's ledger entries must match its status. A won dispute must
   have released its held funds and returned exactly the countered fee; an expired one must
   have written them off and can never carry a countered fee.

In TypeScript: `src/ledger/entries.ts` builds the entries for each lifecycle step as pure
functions (fees are always parameters), `src/ledger/repository.ts` writes them, and
`src/disputes/lifecycle.ts` applies one state change plus its entry inside a transaction.

## Why it was built this way

Money bugs are usually "the code forgot a case". Putting the invariants in the database means
a forgotten case, a hand-written SQL fix in production, or a future developer's shortcut all
hit the same wall. The application still computes the right entries and checks them first so
errors are friendly, but it is not the thing we trust.

The checks are **deferred** because an entry's postings arrive one row at a time; halfway
through, the entry is legitimately unbalanced. Checking at `COMMIT` sees the finished entry.

## How to run it

```bash
docker compose up -d postgres
cp .env.example .env          # first time only
npm test -w @dispute-desk/api # unit + integration (real Postgres)
```

Each integration test file gets its own database cloned from a migrated template, so files run
in parallel without seeing each other's data, and the database behaves exactly as in production.

## What the tests prove

| Test file                            | Proves                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ledger-balance.test.ts`             | Unbalanced entries can be written mid-transaction but **COMMIT fails**; also per-currency, empty and single-posting entries, appending to old entries, reversals                                                                                                                       |
| `ledger-immutability.test.ts`        | 15 UPDATE/DELETE/TRUNCATE attacks all fail, and a fingerprint of history is unchanged afterwards                                                                                                                                                                                       |
| `dispute-state-machine.test.ts`      | All 30 distinct status pairs: the 6 legal ones commit, the 24 illegal ones are rejected by a raw `UPDATE`                                                                                                                                                                              |
| `dispute-ledger-consistency.test.ts` | Raw SQL that gets the ledger out of step with the state is rejected; a second write-off fails; two writers racing to settle one dispute → exactly one wins                                                                                                                             |
| `ledger-property.test.ts`            | 40 random sequential orderings of legal, illegal and repeated transitions across several disputes, plus 25 runs firing them concurrently: only legal histories occur, balances match an independent model, the trial balance nets to 0, each fee is expensed and returned at most once |
| `dispute-ledger-attacks.test.ts`     | Every hole found by the independent review is closed                                                                                                                                                                                                                                   |
| `unit/ledger-entries.test.ts`        | The pure builders follow ADR-002 and balance for any amounts and legal history                                                                                                                                                                                                         |
| `migrations.test.ts`                 | Migrations roll all the way down and back up                                                                                                                                                                                                                                           |

### Mutation check (manual, run once on 2026-12-14)

To check the tests are not vacuous, each rule was deliberately broken in the migration and the
integration suite re-run. Results as observed. This was a manual observation: the console output
was not retained, so the table is a record of what was seen, not a benchmark.

| Mutation                                               | Failing tests                                       |
| ------------------------------------------------------ | --------------------------------------------------- |
| M1 allow `won -> lost`                                 | 2                                                   |
| M2 balance check off by one                            | 3                                                   |
| M3 postings updatable (UPDATE trigger removed)         | 3                                                   |
| M4 lifecycle unique index made non-unique              | 0 at first → added two tests → 2                    |
| M5 balance trigger `NOT DEFERRABLE`                    | first attempt edited a comment (no-op); redone → 18 |
| M6 won-countered-fee check disabled                    | 2                                                   |
| M7 "postings only in the entry's transaction" disabled | 1                                                   |
| M8 settled-held-funds check disabled                   | 0 at first → added a partial write-off test → 1     |
| M9 forged audit events allowed                         | 1                                                   |

This was done by hand and is not part of CI.

## Independent review

A separate reviewer agent attacked the schema with raw SQL. It found four ways to commit a ledger
that disagreed with the dispute's state:

- `SET CONSTRAINTS IMMEDIATE` followed by appended postings;
- reversing a lifecycle entry;
- write skew between two concurrent transactions;
- lifecycle entries with the wrong shape.

It also found smaller gaps: unreadable huge amounts, unaudited deadline changes, and notes that
could claim any actor. All are fixed (ADR-008), and `dispute-ledger-attacks.test.ts` has a test
for each. 14 of those tests were run against the original migrations and failed. The property
test also gained a concurrent variant.

## Three likely interview questions

**1. Why not just check the balance in application code before inserting?**
Because the application is not the only writer. A migration, a support engineer running SQL,
or a new endpoint that skips the helper would all bypass it. The database is the one place
every write passes through. The app still checks first (`assertBalanced`) for a clear error
message, but the guarantee comes from the deferred constraint trigger.

**2. What does DEFERRABLE INITIALLY DEFERRED actually buy you, and can someone turn it off?**
It moves the check from "after each row" to "at COMMIT", which is the first moment a
multi-row entry is complete. `SET CONSTRAINTS ALL IMMEDIATE` makes it run earlier. My first
version had a gap here, and the independent review caught it: postings appended after an
immediate check skipped the dispute-consistency re-check. Now every inserted row that can
change the answer queues its own check, and a test covers exactly that sequence. A superuser or
the table owner can still disable triggers outright, which is why production should run the
app as a role that is neither.

**3. How do you stop the same dispute from being written off twice when the sweeper and
Stripe race?**
Three layers: `expired -> lost` is not a legal transition, so the late Stripe event cannot move
the case; a replayed `expired` is a no-op; and a partial unique index allows only one
`funds_written_off` entry per dispute, so even raw SQL fails with a unique violation. The
transition code also locks the dispute row with `SELECT ... FOR UPDATE`, so two concurrent
writers serialize and the loser sees the new state. Tests cover each layer, including two real
concurrent connections.
